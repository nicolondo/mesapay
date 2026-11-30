// Tiquetes de caja: quién puede abrirlos, el freno del interruptor y qué
// se puede descartar.
//
// El acceso se deja correr DE VERDAD (`posPolicy`), con la sesión y el
// comercio mockeados: lo que hay que proteger es justamente que la ruta
// no se desvíe de la política de la pantalla.
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  role: "operator" as string | null,
  restaurantId: "r1" as string | null,
  posEnabled: true,
  chargeBlocked: false,
  opened: {
    orderId: "o1", shortCode: "AAA111", tableId: "t1", tableNumber: -1000,
    createdTable: true, collected: [] as { orderId: string; shortCode: string }[],
  },
  order: null as null | Record<string, unknown>,
  orderUpdate: vi.fn(),
  audit: vi.fn(),
  publish: vi.fn(),
  openTicket: vi.fn(),
  discard: vi.fn(),
}));
vi.mock("@/lib/secureApi", () => ({ secureApi: (h: unknown) => h }));
vi.mock("@/lib/activeRestaurant", () => ({
  getActiveRestaurantId: async () => m.restaurantId,
  getActiveContext: async () =>
    m.role ? { restaurantId: m.restaurantId, session: { user: { id: "u1", role: m.role } } } : null,
}));
vi.mock("@/lib/chargeGuard", () => ({ isChargeBlocked: async () => m.chargeBlocked }));
vi.mock("@/lib/auditLog", () => ({ recordAuditEvent: m.audit }));
vi.mock("@/lib/events", () => ({ publishOrderEvent: m.publish }));
vi.mock("@/lib/orderLock", () => ({ lockOrder: async () => undefined }));
vi.mock("next-intl/server", () => ({ getLocale: async () => "es" }));
vi.mock("@/lib/pos/posTicket", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  openPosTicketInTx: m.openTicket,
  discardPosTicketInTx: m.discard,
}));
vi.mock("@/lib/db", () => ({
  db: {
    restaurant: { findUnique: async () => ({ posEnabled: m.posEnabled }) },
    order: { findUnique: async () => m.order, update: m.orderUpdate },
    $transaction: async (fn: (tx: unknown) => unknown) => fn({}),
  },
}));

import { DELETE, PATCH, POST } from "./route";

const call = (handler: unknown, method: string, body?: unknown) =>
  (handler as (r: Request) => Promise<Response>)(
    new Request("http://x/api/operator/pos/tickets", {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );

beforeEach(() => {
  m.role = "operator";
  m.restaurantId = "r1";
  m.posEnabled = true;
  m.chargeBlocked = false;
  m.order = null;
  m.orderUpdate.mockReset().mockResolvedValue({});
  m.audit.mockReset().mockResolvedValue(undefined);
  m.publish.mockReset();
  m.openTicket.mockReset().mockResolvedValue(m.opened);
  m.discard.mockReset().mockResolvedValue({ ok: true, shortCode: "AAA111" });
});

describe("abrir un tiquete: quién", () => {
  it.each(["operator", "platform_admin", "group_admin"])(
    "%s puede: son los mismos que entran a la pantalla",
    async (role) => {
      m.role = role;
      expect((await call(POST, "POST", {})).status).toBe(201);
    },
  );

  // La regresión: el layout de /operator los manda a la calle, así que la
  // API tampoco puede abrirles tiquetes del comercio entero.
  it.each(["mesero", "terminal", "kitchen", "bar"])("%s NO puede", async (role) => {
    m.role = role;
    const res = await call(POST, "POST", {});
    expect(res.status).toBe(403);
    expect(m.openTicket).not.toHaveBeenCalled();
  });

  it("sin sesión del comercio, no", async () => {
    m.role = null;
    expect((await call(POST, "POST", {})).status).toBe(403);
    expect(m.openTicket).not.toHaveBeenCalled();
  });

  it("con «solo el administrador cobra», el bloqueado tampoco", async () => {
    m.chargeBlocked = true;
    const res = await call(POST, "POST", {});
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "charge_admin_only" });
    expect(m.openTicket).not.toHaveBeenCalled();
  });

  it("sin comercio activo, no", async () => {
    m.restaurantId = null;
    expect((await call(POST, "POST", {})).status).toBe(400);
  });

  it("renombrar y descartar usan la MISMA puerta", async () => {
    m.role = "mesero";
    m.order = { id: "o1", restaurantId: "r1", status: "open", table: { kind: "pos" } };
    expect((await call(PATCH, "PATCH", { orderId: "o1", customerName: "X" })).status).toBe(403);
    expect((await call(DELETE, "DELETE", { orderId: "o1" })).status).toBe(403);
    expect(m.orderUpdate).not.toHaveBeenCalled();
    expect(m.discard).not.toHaveBeenCalled();
  });
});

describe("abrir un tiquete: el freno del interruptor", () => {
  it("con el POS apagado la ruta no existe y no crea nada", async () => {
    m.posEnabled = false;
    const res = await call(POST, "POST", {});
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "pos_disabled" });
    expect(m.openTicket).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });

  // Se apagó mientras la apertura esperaba el lock del pool: adentro de la
  // transacción se vuelve a mirar y no se crea la fila.
  it("si se apaga en el camino, se responde como inexistente", async () => {
    m.openTicket.mockResolvedValue(null);
    const res = await call(POST, "POST", {});
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "pos_disabled" });
    expect(m.audit).not.toHaveBeenCalled();
    expect(m.publish).not.toHaveBeenCalled();
  });

  it("encendido, devuelve la orden y su fila, y deja rastro", async () => {
    const res = await call(POST, "POST", {});
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({
      orderId: "o1",
      tableId: "t1",
      shortCode: "AAA111",
    });
    expect(m.audit).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "order.pos_ticket.open", restaurantId: "r1" }),
    );
    expect(m.publish).toHaveBeenCalled();
  });

  // El recolector de residuos corre dentro de la apertura y deja su
  // propio rastro, distinto del descarte que hace el cajero.
  it("los residuos recogidos quedan auditados aparte", async () => {
    m.openTicket.mockResolvedValue({
      ...m.opened,
      collected: [{ orderId: "viejo1", shortCode: "ZZZ999" }],
    });
    expect((await call(POST, "POST", {})).status).toBe(201);
    expect(m.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "order.pos_ticket.collect",
        target: { type: "order", id: "viejo1" },
      }),
    );
    expect(m.audit).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "order.pos_ticket.open" }),
    );
  });

  it("sin residuos no deja rastro de recolección", async () => {
    expect((await call(POST, "POST", {})).status).toBe(201);
    expect(m.audit).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: "order.pos_ticket.collect" }),
    );
  });

  it("el nombre del cliente llega normalizado al pool", async () => {
    await call(POST, "POST", { customerName: "  Laura\n Gómez  " });
    expect(m.openTicket).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ customerName: "Laura Gómez" }),
    );
  });

  it("sin nombre se abre igual: no bloquea", async () => {
    await call(POST, "POST", {});
    expect(m.openTicket).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ customerName: null }),
    );
  });
});

describe("renombrar", () => {
  beforeEach(() => {
    m.order = { id: "o1", restaurantId: "r1", status: "open", table: { kind: "pos" } };
  });

  it("guarda el nombre normalizado", async () => {
    const res = await call(PATCH, "PATCH", { orderId: "o1", customerName: "  Laura  " });
    expect(res.status).toBe(200);
    expect(m.orderUpdate).toHaveBeenCalledWith({
      where: { id: "o1" },
      data: { customerName: "Laura" },
    });
  });

  it("vaciarlo lo deja en null: el pedido cae a su código corto", async () => {
    await call(PATCH, "PATCH", { orderId: "o1", customerName: "   " });
    expect(m.orderUpdate).toHaveBeenCalledWith({
      where: { id: "o1" },
      data: { customerName: null },
    });
  });

  it("mandar null explícito también lo borra", async () => {
    await call(PATCH, "PATCH", { orderId: "o1", customerName: null });
    expect(m.orderUpdate).toHaveBeenCalledWith({
      where: { id: "o1" },
      data: { customerName: null },
    });
  });

  it("una cuenta de otro comercio no se toca", async () => {
    m.order = { ...m.order, restaurantId: "otro" };
    expect((await call(PATCH, "PATCH", { orderId: "o1", customerName: "X" })).status).toBe(404);
    expect(m.orderUpdate).not.toHaveBeenCalled();
  });

  it("una mesa del salón tampoco: esta ruta es sólo de caja", async () => {
    m.order = { ...m.order, table: { kind: "standard" } };
    expect((await call(PATCH, "PATCH", { orderId: "o1", customerName: "X" })).status).toBe(400);
  });

  it.each(["paid", "cancelled"])("una cuenta %s ya no se renombra", async (status) => {
    m.order = { ...m.order, status };
    const res = await call(PATCH, "PATCH", { orderId: "o1", customerName: "X" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "ticket_closed" });
  });
});

describe("descartar", () => {
  it("un tiquete vacío se descarta bajo el lock de la cuenta", async () => {
    const res = await call(DELETE, "DELETE", { orderId: "o1" });
    expect(res.status).toBe(200);
    // La decisión la toma la lectura de ADENTRO de la transacción.
    expect(m.discard).toHaveBeenCalledWith(expect.anything(), "o1", "r1");
    expect(m.audit).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "order.pos_ticket.discard" }),
    );
  });

  it("con comida pedida NO: eso se cancela por el camino de siempre", async () => {
    m.discard.mockResolvedValue({ ok: false, error: "ticket_not_empty" });
    const res = await call(DELETE, "DELETE", { orderId: "o1" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "ticket_not_empty" });
    expect(m.audit).not.toHaveBeenCalled();
    expect(m.publish).not.toHaveBeenCalled();
  });

  it("una mesa del salón no se descarta por acá", async () => {
    m.discard.mockResolvedValue({ ok: false, error: "not_a_pos_ticket" });
    const res = await call(DELETE, "DELETE", { orderId: "o1" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "not_a_pos_ticket" });
  });

  it("de otro comercio, no existe", async () => {
    m.discard.mockResolvedValue({ ok: false, error: "not_found" });
    expect((await call(DELETE, "DELETE", { orderId: "o1" })).status).toBe(404);
  });

  it("con el POS apagado no se descarta nada", async () => {
    m.posEnabled = false;
    expect((await call(DELETE, "DELETE", { orderId: "o1" })).status).toBe(404);
    expect(m.discard).not.toHaveBeenCalled();
  });
});
