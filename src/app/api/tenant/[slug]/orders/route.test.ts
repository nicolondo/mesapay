import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Una FACTURA MANUAL (mesa `kind = manual`) es un documento, no un pedido a
 * preparar. Al mandarle una ronda desde la carta, sus platos tienen que
 * nacer como una línea libre — servidos, en "counter" — y no puede haber
 * marchado automático ni comanda, aunque la estación tenga auto-fire. Una
 * mesa física con la misma configuración sigue el camino de siempre.
 */
const h = vi.hoisted(() => {
  const created = { items: [] as Record<string, unknown>[], rounds: [] as Record<string, unknown>[] };
  const tx = {
    order: {
      findUnique: vi.fn(),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: "order-1",
        status: "open",
        placedAt: null,
        servedAt: null,
        shortCode: "AAAAAA-BBBBBB",
        ...data,
      })),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: "order-1",
        shortCode: "AAAAAA-BBBBBB",
        ...data,
      })),
    },
    round: {
      aggregate: vi.fn(async () => ({ _max: { seq: null } })),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const round = { id: "round-1", ...data };
        created.rounds.push(round);
        return round;
      }),
      update: vi.fn(async () => ({})),
    },
    orderItem: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const item = { id: `item-${created.items.length + 1}`, ...data };
        created.items.push(item);
        return item;
      }),
      findMany: vi.fn(async () => created.items),
    },
    // Factura emitida antes de cobrar: ninguna, salvo donde se siembra.
    simpleInvoice: { findUnique: vi.fn(async (): Promise<unknown> => null) },
  };
  return {
    created,
    tx,
    tenant: {
      id: "rest-1",
      slug: "chefburger",
      serviceMode: "table",
      hasBar: true,
      barSubStations: [] as string[],
      kitchenAutoFire: true,
      barAutoFire: true,
    },
    table: vi.fn(),
    // Contexto activo (sesión de personal + comercio impersonado). Null =
    // pide el comensal desde su celular.
    activeContext: vi.fn(async (): Promise<unknown> => null),
    autoFire: vi.fn(async () => [{ station: "kitchen", barSubStation: null }]),
    tickets: vi.fn(async () => {}),
    recompute: vi.fn(async (_tx: unknown, id: string) => ({ id, shortCode: "AAAAAA-BBBBBB" })),
    reviewNotify: vi.fn(async () => {}),
  };
});

vi.mock("@/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("@/lib/db", () => ({
  db: {
    restaurant: { findUnique: vi.fn(async () => h.tenant) },
    table: { findUnique: h.table },
    menuItem: {
      findMany: vi.fn(async () => [
        {
          id: "item-lomo",
          restaurantId: "rest-1",
          name: "Lomo",
          priceCents: 3200000,
          prepStation: null,
          prepMinutes: 15,
          modifiers: null,
          available: true,
          category: { kind: "food", prepStation: "kitchen", barSubStation: null },
        },
      ]),
    },
    $transaction: vi.fn(async (fn: (t: typeof h.tx) => Promise<unknown>) => fn(h.tx)),
  },
}));
vi.mock("@/lib/dinerSession", () => ({ getDiner: vi.fn(async () => null) }));
vi.mock("@/lib/activeRestaurant", () => ({ getActiveContext: h.activeContext }));
vi.mock("@/lib/dinerDiscount", () => ({ dinerBenefit: vi.fn(async () => null) }));
vi.mock("@/lib/events", () => ({ publishOrderEvent: vi.fn() }));
vi.mock("@/lib/orderLock", () => ({ lockOrder: vi.fn(async () => {}) }));
vi.mock("@/lib/orders", () => ({ recomputeOrderLinesInTx: h.recompute }));
vi.mock("@/lib/kds/autoFire", () => ({ autoFireRoundInTx: h.autoFire }));
vi.mock("@/lib/kds/autoFireTickets", () => ({ notifyAutoFiredTickets: h.tickets }));
vi.mock("next-intl/server", () => ({ getLocale: vi.fn(async () => "es") }));
vi.mock("@/lib/orderReviewNotify", () => ({ notifyMeserosIfReviewNeeded: h.reviewNotify }));

import { POST } from "./route";
import { OrderInvoicedError } from "@/lib/orders/orderInvoicedError";
import { ROUND_ITEM_MAX_QTY, STAFF_ROUND_ITEM_MAX_QTY } from "@/lib/orders/roundLimits";

const send = () =>
  POST(
    new Request("http://localhost/api/tenant/chefburger/orders", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tableId: "table-x",
        items: [{ menuItemId: "item-lomo", qty: 2 }],
      }),
    }),
    { params: Promise.resolve({ slug: "chefburger" }) },
  );

beforeEach(() => {
  vi.clearAllMocks();
  h.created.items.length = 0;
  h.created.rounds.length = 0;
  h.activeContext.mockResolvedValue(null);
});

describe("POST /api/tenant/[slug]/orders — cantidades de grupos y eventos", () => {
  const sendQuantities = (quantities: number[], extra: Record<string, unknown> = {}) => POST(
    new Request("http://localhost/api/tenant/chefburger/orders?op=1", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...extra,
        tableId: "table-x",
        items: quantities.map((qty, i) => ({ menuItemId: "item-lomo", qty, notes: `grupo ${i + 1}` })),
      }),
    }),
    { params: Promise.resolve({ slug: "chefburger" }) },
  );
  const staff = (role: string, restaurantId: string | null = "rest-1") => ({
    session: { user: { id: "staff-1", name: "Personal", email: "staff@example.test", role } },
    restaurantId,
    impersonating: role === "platform_admin",
    groupId: null,
  });
  beforeEach(() => {
    h.table.mockResolvedValue({ id: "table-x", restaurantId: "rest-1", number: 1, kind: "standard" });
  });

  it.each(["operator", "mesero", "platform_admin"])("%s puede enviar las cantidades de la captura sin recortarlas", async (role) => {
    h.activeContext.mockResolvedValue(staff(role));
    const res = await sendQuantities([35, 30, 19, 25]);
    expect(res.status).toBe(200);
    expect(h.created.items.map((item) => item.qty)).toEqual([35, 30, 19, 25]);
    expect(h.created.rounds).toHaveLength(1);
    expect(h.recompute).toHaveBeenCalledTimes(1);
  });

  it("el comensal conserva su máximo y recibe un motivo específico", async () => {
    const res = await sendQuantities([35], { operatorMode: true, isStaff: true });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "quantity_limit_exceeded", maxQty: ROUND_ITEM_MAX_QTY });
    expect(h.created.items).toHaveLength(0);
    expect(h.created.rounds).toHaveLength(0);
    expect(h.tickets).not.toHaveBeenCalled();
  });

  it.each(["rest-2", null])("la sesión de personal fuera del comercio (%s) no amplía el límite", async (restaurantId) => {
    h.activeContext.mockResolvedValue(staff("operator", restaurantId));
    const res = await sendQuantities([35]);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "quantity_limit_exceeded", maxQty: ROUND_ITEM_MAX_QTY });
    expect(h.created.rounds).toHaveLength(0);
  });

  it("sigue aceptando el máximo del comensal", async () => {
    const res = await sendQuantities([ROUND_ITEM_MAX_QTY]);
    expect(res.status).toBe(200);
    expect(h.created.items[0].qty).toBe(ROUND_ITEM_MAX_QTY);
  });

  it("el personal también tiene un máximo explícito, sin guardado parcial", async () => {
    h.activeContext.mockResolvedValue(staff("operator"));
    const res = await sendQuantities([35, STAFF_ROUND_ITEM_MAX_QTY + 1]);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "quantity_limit_exceeded", maxQty: STAFF_ROUND_ITEM_MAX_QTY });
    expect(h.created.items).toHaveLength(0);
    expect(h.created.rounds).toHaveLength(0);
  });

  it("rechaza importes fuera del techo cobrable antes de crear la orden o imprimir", async () => {
    h.activeContext.mockResolvedValue(staff("operator"));
    const res = await sendQuantities([STAFF_ROUND_ITEM_MAX_QTY]);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "order_amount_limit_exceeded" });
    expect(h.tx.order.create).not.toHaveBeenCalled();
    expect(h.created.items).toHaveLength(0);
    expect(h.created.rounds).toHaveLength(0);
    expect(h.tickets).not.toHaveBeenCalled();
  });

  it("el límite de importe considera el saldo previo, los impuestos y la propina", async () => {
    h.activeContext.mockResolvedValue(staff("operator"));
    h.tx.order.findUnique.mockResolvedValueOnce({
      id: "order-1", restaurantId: "rest-1", tableId: "table-x", status: "placed",
      subtotalCents: 1_400_000_000, taxCents: 80_000_000, tipCents: 10_000_000,
    });
    const res = await sendQuantities([35], { orderId: "order-1" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "order_amount_limit_exceeded" });
    expect(h.created.rounds).toHaveLength(0);
    expect(h.recompute).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5])("rechaza la cantidad inválida %s aunque sea personal", async (qty) => {
    h.activeContext.mockResolvedValue(staff("operator"));
    const res = await sendQuantities([qty]);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid payload" });
    expect(h.created.items).toHaveLength(0);
  });
});

/**
 * Quién montó la ronda: si detrás del request hay personal del comercio (el
 * mesero tomando el pedido desde la carta con su sesión), la ronda queda a
 * su nombre para que cocina sepa quién fue. El comensal no deja huella.
 */
describe("POST /api/tenant/[slug]/orders — quién montó la ronda", () => {
  const mesa = { id: "table-x", restaurantId: "rest-1", number: 4, kind: "standard" };
  const staff = (role: string, restaurantId: string | null, name: string | null = "Juan") => ({
    session: { user: { id: "user-juan", email: "juan.perez@resto.co", name, role } },
    restaurantId,
    impersonating: false,
    groupId: null,
  });

  it("con sesión de mesero del comercio la ronda queda estampada con nombre y rol", async () => {
    h.table.mockResolvedValue(mesa);
    h.activeContext.mockResolvedValue(staff("mesero", "rest-1"));

    const res = await send();
    expect(res.status).toBe(200);
    expect(h.created.rounds[0]).toMatchObject({
      placedByUserId: "user-juan",
      placedByName: "Juan",
      placedByRole: "mesero",
    });
    // El nombre del comensal por plato es otra cosa y no se toca.
    expect(h.created.items[0].guestName).toBeUndefined();
  });

  it("sin sesión de personal (pide el comensal) los tres campos quedan en null", async () => {
    h.table.mockResolvedValue(mesa);

    const res = await send();
    expect(res.status).toBe(200);
    expect(h.created.rounds[0]).toMatchObject({
      placedByUserId: null,
      placedByName: null,
      placedByRole: null,
    });
  });

  it("personal de OTRO comercio no estampa nada", async () => {
    h.table.mockResolvedValue(mesa);
    h.activeContext.mockResolvedValue(staff("mesero", "rest-2"));

    await send();
    expect(h.created.rounds[0]).toMatchObject({ placedByUserId: null, placedByName: null });
  });

  it("un usuario sin nombre queda identificado por su correo", async () => {
    h.table.mockResolvedValue(mesa);
    h.activeContext.mockResolvedValue(staff("operator", "rest-1", null));

    await send();
    expect(h.created.rounds[0]).toMatchObject({ placedByName: "juan.perez", placedByRole: "operator" });
  });
});

describe("POST /api/tenant/[slug]/orders — factura manual", () => {
  it("los platos nacen servidos en counter, la ronda ya entregada, sin marchado ni comanda", async () => {
    h.table.mockResolvedValue({
      id: "table-x",
      restaurantId: "rest-1",
      number: -100,
      kind: "manual",
    });

    const res = await send();
    expect(res.status).toBe(200);

    // El plato: como una línea libre — nadie lo prepara ni lo entrega.
    expect(h.created.items).toHaveLength(1);
    expect(h.created.items[0]).toMatchObject({
      menuItemId: "item-lomo",
      qty: 2,
      station: "counter",
      barSubStation: null,
      kitchenStatus: "ready",
    });
    expect(h.created.items[0].servedAt).toBeInstanceOf(Date);

    // La ronda nace entregada: el Salón busca "listo sin entregar" y el
    // tablero de cocina rondas placed/in_kitchen/ready.
    expect(h.created.rounds[0]).toMatchObject({ status: "served" });
    expect(h.created.rounds[0].readyAt).toBeInstanceOf(Date);
    expect(h.tx.round.update).not.toHaveBeenCalled();

    // La cuenta queda "served" con su sello.
    expect(h.tx.order.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "served", servedAt: expect.any(Date) }),
      }),
    );

    // Con auto-fire activo en cocina y barra igual NO se marcha nada ni
    // sale comanda: ticket.printable / PrintJob nunca se disparan.
    expect(h.autoFire).not.toHaveBeenCalled();
    expect(h.tickets).toHaveBeenCalledWith(
      expect.objectContaining({ rounds: [{ roundId: "round-1", groups: [] }] }),
    );
  });

  it("una mesa física con la misma configuración sigue yendo a cocina", async () => {
    h.table.mockResolvedValue({
      id: "table-x",
      restaurantId: "rest-1",
      number: 4,
      kind: "standard",
    });

    const res = await send();
    expect(res.status).toBe(200);

    expect(h.created.items[0]).toMatchObject({
      station: "kitchen",
      kitchenStatus: "placed",
    });
    expect(h.created.items[0].servedAt).toBeUndefined();
    expect(h.created.rounds[0]).toMatchObject({ status: "placed" });
    expect(h.created.rounds[0].readyAt).toBeUndefined();
    expect(h.tx.order.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "placed" }) }),
    );
    expect(h.autoFire).toHaveBeenCalledTimes(1);
    expect(h.tickets).toHaveBeenCalledWith(
      expect.objectContaining({
        rounds: [{ roundId: "round-1", groups: [{ station: "kitchen", barSubStation: null }] }],
      }),
    );
  });
});

describe("POST /api/tenant/[slug]/orders — cuenta ya facturada (factura antes de cobrar)", () => {
  const mesa = { id: "table-x", restaurantId: "rest-1", number: 4, kind: "standard" };
  const sendTo = (orderId: string) =>
    POST(
      new Request("http://localhost/api/tenant/chefburger/orders", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tableId: "table-x", orderId, items: [{ menuItemId: "item-lomo", qty: 1 }] }),
      }),
      { params: Promise.resolve({ slug: "chefburger" }) },
    );

  it("no se le suma una ronda: OrderInvoicedError (secureApi ⇒ 409 order_invoiced) y nada se crea", async () => {
    h.table.mockResolvedValue(mesa);
    h.tx.order.findUnique.mockResolvedValue({
      id: "order-9",
      restaurantId: "rest-1",
      tableId: "table-x",
      status: "served",
    });
    h.tx.simpleInvoice.findUnique.mockResolvedValue({
      id: "inv-1",
      invoiceNumber: 6490,
      snapshot: { invoicePrefix: "FESM" },
    });
    await expect(sendTo("order-9")).rejects.toBeInstanceOf(OrderInvoicedError);
    expect(h.created.rounds).toHaveLength(0);
    expect(h.created.items).toHaveLength(0);
  });
});


/**
 * Aviso «Revisar»: una ronda del COMENSAL sobre una cuenta que ya existía
 * se evalúa para avisar por push a los meseros de la mesa; la del personal
 * no (el personal ve el aviso en pantalla antes de confirmar).
 */
describe("POST /api/tenant/[slug]/orders — aviso «Revisar» a los meseros", () => {
  const mesa = { id: "table-x", restaurantId: "rest-1", number: 4, kind: "standard" };
  const sendTo = (orderId?: string) =>
    POST(
      new Request("http://localhost/api/tenant/chefburger/orders", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tableId: "table-x", orderId, items: [{ menuItemId: "item-lomo", qty: 1 }] }),
      }),
      { params: Promise.resolve({ slug: "chefburger" }) },
    );
  const existing = { id: "order-9", restaurantId: "rest-1", tableId: "table-x", status: "served" };

  it("ronda del comensal en una cuenta abierta: se evalúa y avisa", async () => {
    h.table.mockResolvedValue(mesa);
    h.tx.order.findUnique.mockResolvedValue(existing);
    h.tx.simpleInvoice.findUnique.mockResolvedValue(null);
    expect((await sendTo("order-9")).status).toBe(200);
    expect(h.reviewNotify).toHaveBeenCalledWith(expect.objectContaining({ restaurantId: "rest-1" }));
  });

  it("la ronda del personal no manda push (su aviso es en pantalla)", async () => {
    h.table.mockResolvedValue(mesa);
    h.tx.order.findUnique.mockResolvedValue(existing);
    h.tx.simpleInvoice.findUnique.mockResolvedValue(null);
    h.activeContext.mockResolvedValue({
      session: { user: { id: "u", email: "m@resto.co", name: "M", role: "mesero" } },
      restaurantId: "rest-1",
      impersonating: false,
      groupId: null,
    });
    await sendTo("order-9");
    expect(h.reviewNotify).not.toHaveBeenCalled();
  });

  it("la primera ronda (cuenta nueva) no tiene nada que revisar", async () => {
    h.table.mockResolvedValue(mesa);
    await sendTo();
    expect(h.reviewNotify).not.toHaveBeenCalled();
  });
});
