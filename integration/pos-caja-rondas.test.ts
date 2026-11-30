// EL POS DE CAJA CONTRA POSTGRESQL: las tres cosas que el revisor
// reprodujo a mano.
//
//   1. Cobrar dos veces el mismo plato al retomar un tiquete o al
//      reintentar un envío que perdió la respuesta.
//   2. Entregar en el Salón un café de caja que nadie pagó.
//   3. Escribir sobre una fila `pos` saltándose la política de la caja.
//
// Se llama a los HANDLERS de verdad; lo único mockeado es la sesión.
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../src/lib/db";

const scope = vi.hoisted(() => ({
  restaurantId: "",
  userId: "",
  role: "operator" as string,
}));
vi.mock("../src/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("../src/auth", () => ({
  auth: async () => ({
    user: { id: scope.userId, role: scope.role, restaurantId: scope.restaurantId },
  }),
}));
vi.mock("../src/lib/activeRestaurant", () => ({
  getActiveRestaurantId: async () => scope.restaurantId,
  getActiveContext: async () => ({
    restaurantId: scope.restaurantId,
    session: { user: { id: scope.userId, role: scope.role } },
  }),
}));
vi.mock("../src/lib/dinerSession", () => ({ getDiner: async () => null }));
vi.mock("../src/lib/events", () => ({ publishOrderEvent: vi.fn() }));
const audit = vi.hoisted(() => vi.fn(async (_e: { kind: string }) => undefined));
vi.mock("../src/lib/auditLog", () => ({ recordAuditEvent: audit }));
vi.mock("../src/lib/kds/autoFireTickets", () => ({
  notifyAutoFiredTickets: vi.fn(async () => undefined),
}));
vi.mock("../src/lib/orderReviewNotify", () => ({
  notifyMeserosIfReviewNeeded: vi.fn(async () => undefined),
}));
vi.mock("next-intl/server", () => ({ getLocale: async () => "es" }));
vi.mock("../src/lib/push", () => ({ sendPushToMeserosForTable: vi.fn(async () => undefined) }));

import { POST as crearRonda } from "../src/app/api/tenant/[slug]/orders/route";
import {
  DELETE as descartarTiquete,
  GET as totalTiquete,
  POST as abrirTiquete,
} from "../src/app/api/operator/pos/tickets/route";
import { PATCH as tocarPlato } from "../src/app/api/operator/order-items/[id]/route";
import { PATCH as tocarRonda } from "../src/app/api/operator/rounds/[id]/route";
import { PATCH as tocarOrden } from "../src/app/api/operator/orders/[id]/route";
import { POST as moverPlato } from "../src/app/api/operator/order-items/[id]/move/route";
import { POST as moverCuenta } from "../src/app/api/operator/orders/[id]/move/route";
import { listOpenOrders } from "../src/lib/shift";
import { activateOpenRounds } from "../src/lib/prepaidRounds";
import { servableRoundsWhere } from "../src/lib/pos/posServe";
import { roundBodyHash } from "../src/lib/pos/posRoundToken";
import { syncOrderSubtotalFromLiveItems } from "../src/lib/orderTotals";

const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["127.0.0.1", "localhost"].includes(url.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(url.pathname)) {
  throw new Error("Isolated local database required");
}

const tenants: string[] = [];
let slug = "";
let itemId = "";
let salonTableId = "";

async function fixture(opts: { posEnabled?: boolean; serviceMode?: "table" | "counter" } = {}) {
  const uid = randomUUID();
  const restaurant = await db.restaurant.create({
    data: {
      name: "Caja integración",
      slug: `caja-${uid}`,
      serviceMode: opts.serviceMode ?? "table",
      posEnabled: opts.posEnabled ?? true,
      hasBar: false,
    },
  });
  tenants.push(restaurant.id);
  scope.restaurantId = restaurant.id;
  scope.role = "operator";
  slug = restaurant.slug;
  const user = await db.user.create({
    data: {
      restaurantId: restaurant.id,
      email: `caja-${uid}@example.test`,
      name: "Cajera",
      role: "operator",
      passwordHash: "x",
    },
  });
  scope.userId = user.id;
  // Categoría de MOSTRADOR: sus platos nacen `ready`. Es justo el caso
  // que dejaba entregar sin cobrar.
  const category = await db.category.create({
    data: {
      restaurantId: restaurant.id,
      label: "Café",
      slug: `cafe-${uid}`,
      prepStation: "counter",
    },
  });
  const item = await db.menuItem.create({
    data: {
      restaurantId: restaurant.id,
      categoryId: category.id,
      name: "Tinto campesino",
      priceCents: 280_000,
    },
  });
  itemId = item.id;
  const salon = await db.table.create({
    data: { restaurantId: restaurant.id, number: 7, qrToken: randomUUID() },
  });
  salonTableId = salon.id;
  return restaurant;
}

const json = (body: unknown, method = "POST") =>
  new Request("http://x/api", { method, body: JSON.stringify(body) });

async function abrir() {
  const res = await abrirTiquete(json({}));
  expect(res.status).toBe(201);
  return (await res.json()) as { orderId: string; tableId: string };
}

const mandarRonda = (body: Record<string, unknown>) =>
  crearRonda(json(body), { params: Promise.resolve({ slug }) });

const linea = () => [{ menuItemId: itemId, qty: 1 }];

const rondas = (orderId: string) => db.round.count({ where: { orderId } });
const unidades = async (orderId: string) =>
  (await db.orderItem.aggregate({ where: { orderId, cancelledAt: null }, _sum: { qty: true } }))
    ._sum.qty ?? 0;

afterAll(async () => {
  await db.restaurant.deleteMany({ where: { id: { in: tenants } } });
  await db.$disconnect();
});

describe("el mismo envío no se cobra dos veces", () => {
  beforeEach(fixture);

  it("reintentar con el mismo token deja UNA ronda y UN plato", async () => {
    const ticket = await abrir();
    const cuerpo = { tableId: ticket.tableId, orderId: ticket.orderId, roundToken: "token-mismo-1", items: linea() };

    const primera = await mandarRonda(cuerpo);
    expect(primera.status).toBe(200);
    // La respuesta se perdió y el cajero reintentó: mismo token.
    const reintento = await mandarRonda(cuerpo);
    expect(reintento.status).toBe(200);
    expect(await reintento.json()).toMatchObject({ replayed: true });

    expect(await rondas(ticket.orderId)).toBe(1);
    expect(await unidades(ticket.orderId)).toBe(1);
    const order = await db.order.findUniqueOrThrow({ where: { id: ticket.orderId } });
    expect(order.subtotalCents).toBe(280_000);
  });

  it("…y con OTRO token sí entra otra ronda: el freno no es ciego", async () => {
    const ticket = await abrir();
    const base = { tableId: ticket.tableId, orderId: ticket.orderId, items: linea() };
    await mandarRonda({ ...base, roundToken: "token-mismo-1" });
    await mandarRonda({ ...base, roundToken: "token-otro-2" });
    expect(await rondas(ticket.orderId)).toBe(2);
    expect(await unidades(ticket.orderId)).toBe(2);
  });

  it("dos envíos simultáneos del mismo token no duplican nada", async () => {
    const ticket = await abrir();
    const cuerpo = { tableId: ticket.tableId, orderId: ticket.orderId, roundToken: "token-paralelo", items: linea() };
    const res = await Promise.all([mandarRonda(cuerpo), mandarRonda(cuerpo)]);
    expect(res.map((r) => r.status)).toEqual([200, 200]);
    expect(await rondas(ticket.orderId)).toBe(1);
    expect(await unidades(ticket.orderId)).toBe(1);
  });

  it("sin token, el comportamiento es el de siempre", async () => {
    const ticket = await abrir();
    const base = { tableId: ticket.tableId, orderId: ticket.orderId, items: linea() };
    await mandarRonda(base);
    await mandarRonda(base);
    expect(await rondas(ticket.orderId)).toBe(2);
  });
});

describe("un café de caja sin cobrar no se entrega", () => {
  beforeEach(fixture);

  /** La MISMA consulta que arma la cola del Salón. */
  const colaDelSalon = (restaurantId: string) =>
    db.round.findMany({
      where: servableRoundsWhere({
        order: { restaurantId, status: { not: "cancelled" } },
        items: { some: { kitchenStatus: "ready", servedAt: null, cancelledAt: null } },
      }),
      select: { id: true },
    });

  it("no aparece en el Salón hasta que entra la plata", async () => {
    const r = scope.restaurantId;
    const ticket = await abrir();
    await mandarRonda({ tableId: ticket.tableId, orderId: ticket.orderId, items: linea() });

    // El plato nació `ready` (estación mostrador) con la ronda `open`.
    const plato = await db.orderItem.findFirstOrThrow({ where: { orderId: ticket.orderId } });
    expect(plato.kitchenStatus).toBe("ready");
    expect(await colaDelSalon(r)).toEqual([]);

    // Se cobra: el pago suelta la ronda y ahí sí hay que entregarlo.
    await db.$transaction(async (tx) => {
      await tx.order.update({ where: { id: ticket.orderId }, data: { status: "paid" } });
      await activateOpenRounds(tx, ticket.orderId);
    });
    expect(await colaDelSalon(r)).toHaveLength(1);
  });

  it("tampoco se puede marcar entregado por la API", async () => {
    const ticket = await abrir();
    await mandarRonda({ tableId: ticket.tableId, orderId: ticket.orderId, items: linea() });
    const plato = await db.orderItem.findFirstOrThrow({ where: { orderId: ticket.orderId } });

    const res = await tocarPlato(json({ served: true }, "PATCH"), {
      params: Promise.resolve({ id: plato.id }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "pos_round_unpaid" });
    expect((await db.orderItem.findUniqueOrThrow({ where: { id: plato.id } })).servedAt).toBeNull();

    await db.$transaction((tx) => activateOpenRounds(tx, ticket.orderId));
    const despues = await tocarPlato(json({ served: true }, "PATCH"), {
      params: Promise.resolve({ id: plato.id }),
    });
    expect(despues.status).toBe(200);
    expect((await db.orderItem.findUniqueOrThrow({ where: { id: plato.id } })).servedAt).not.toBeNull();
  });

  it("PARIDAD: una mesa del salón se entrega exactamente como antes", async () => {
    const r = scope.restaurantId;
    const res = await mandarRonda({ tableId: salonTableId, items: linea() });
    expect(res.status).toBe(200);
    // Mesa normal: la ronda nace `placed` y el plato de mostrador `ready`.
    expect(await colaDelSalon(r)).toHaveLength(1);
    const plato = await db.orderItem.findFirstOrThrow({ where: { menuItemId: itemId } });
    const entregado = await tocarPlato(json({ served: true }, "PATCH"), {
      params: Promise.resolve({ id: plato.id }),
    });
    expect(entregado.status).toBe(200);
  });
});

describe("PARIDAD: un comercio de MOSTRADOR no cambia", () => {
  it("su ronda prepaga sigue viéndose en el Salón como en origin/main", async () => {
    await fixture({ serviceMode: "counter", posEnabled: false });
    const r = scope.restaurantId;
    const res = await mandarRonda({ tableId: salonTableId, items: linea() });
    expect(res.status).toBe(200);
    const ronda = await db.round.findFirstOrThrow({ where: { order: { restaurantId: r } } });
    // Prepaga: nace `open`, igual que antes de este PR…
    expect(ronda.status).toBe("open");
    // …y el Salón la sigue mostrando: el filtro nuevo sólo mira `pos`.
    const cola = await db.round.findMany({
      where: servableRoundsWhere({
        order: { restaurantId: r, status: { not: "cancelled" } },
        items: { some: { kitchenStatus: "ready", servedAt: null, cancelledAt: null } },
      }),
      select: { id: true },
    });
    expect(cola).toHaveLength(1);
  });
});

describe("la ruta compartida no se salta la política de la caja", () => {
  beforeEach(fixture);

  it("con la caja APAGADA, una fila `pos` que ya existe deja de aceptar platos", async () => {
    const ticket = await abrir();
    await db.restaurant.update({
      where: { id: scope.restaurantId },
      data: { posEnabled: false },
    });
    const res = await mandarRonda({ tableId: ticket.tableId, orderId: ticket.orderId, items: linea() });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "pos_disabled" });
    expect(await rondas(ticket.orderId)).toBe(0);
  });

  it.each(["mesero", "terminal", "kitchen"])("un %s no escribe en un tiquete de caja", async (role) => {
    const ticket = await abrir();
    scope.role = role;
    const res = await mandarRonda({ tableId: ticket.tableId, orderId: ticket.orderId, items: linea() });
    expect(res.status).toBe(403);
    expect(await rondas(ticket.orderId)).toBe(0);
  });

  it("una fila `pos` nunca estrena cuenta por este camino", async () => {
    const ticket = await abrir();
    await db.order.update({ where: { id: ticket.orderId }, data: { status: "paid" } });
    // Sin `orderId`: sería una cuenta nueva sobre la fila, sin pasar por el pool.
    const res = await mandarRonda({ tableId: ticket.tableId, items: linea() });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "pos_ticket_required" });
  });

  it("PARIDAD: una mesa del salón no pasa por nada de esto", async () => {
    scope.role = "mesero";
    const res = await mandarRonda({ tableId: salonTableId, items: linea() });
    expect(res.status).toBe(200);
  });
});

describe("descartar no puede tumbar una venta viva", () => {
  beforeEach(fixture);

  it("si entró una ronda en el ínterin, el descarte se rechaza", async () => {
    const ticket = await abrir();
    await mandarRonda({ tableId: ticket.tableId, orderId: ticket.orderId, items: linea() });
    const res = await descartarTiquete(json({ orderId: ticket.orderId }, "DELETE"));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "ticket_not_empty" });
    const order = await db.order.findUniqueOrThrow({ where: { id: ticket.orderId } });
    expect(order.status).toBe("open");
  });

  it("vacío sí, y queda cancelado", async () => {
    const ticket = await abrir();
    const res = await descartarTiquete(json({ orderId: ticket.orderId }, "DELETE"));
    expect(res.status).toBe(200);
    const order = await db.order.findUniqueOrThrow({ where: { id: ticket.orderId } });
    expect(order.status).toBe("cancelled");
  });

  it("una cuenta ya cobrada no se descarta", async () => {
    const ticket = await abrir();
    await db.order.update({ where: { id: ticket.orderId }, data: { status: "paid" } });
    const res = await descartarTiquete(json({ orderId: ticket.orderId }, "DELETE"));
    expect(res.status).toBe(409);
    const order = await db.order.findUniqueOrThrow({ where: { id: ticket.orderId } });
    expect(order.status).toBe("paid");
  });
});

describe("el token es SÓLO de la caja", () => {
  beforeEach(fixture);

  it("en una mesa del salón se ignora: el mismo token manda DOS rondas", async () => {
    const primera = await mandarRonda({ tableId: salonTableId, items: linea() });
    const { orderId } = (await primera.json()) as { orderId: string };

    // El MISMO token, dos veces, sobre la misma cuenta. En la caja esto
    // sería un reintento; en una mesa el campo ni se mira.
    const cuerpo = { tableId: salonTableId, orderId, roundToken: "token-de-mesa-xx", items: linea() };
    const a = await mandarRonda(cuerpo);
    const b = await mandarRonda(cuerpo);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(await a.json()).not.toHaveProperty("replayed");
    expect(await b.json()).not.toHaveProperty("replayed");

    const order = await db.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { rounds: true },
    });
    // PARIDAD con origin/main: tres rondas, y la columna ni se tocó.
    expect(order.rounds).toHaveLength(3);
    expect(order.rounds.every((r) => r.clientToken === null)).toBe(true);
  });

  it("en un tiquete de caja sí se guarda", async () => {
    const ticket = await abrir();
    await mandarRonda({ tableId: ticket.tableId, orderId: ticket.orderId, roundToken: "token-de-caja", items: linea() });
    const round = await db.round.findFirstOrThrow({ where: { orderId: ticket.orderId } });
    expect(round.clientToken).toBe("token-de-caja");
  });
});

describe("el mismo token con otro cuerpo no es un reintento", () => {
  beforeEach(fixture);

  it("una unidad más con el token viejo da 409, nunca 200", async () => {
    const ticket = await abrir();
    const base = { tableId: ticket.tableId, orderId: ticket.orderId, roundToken: "token-reintento" };
    expect((await mandarRonda({ ...base, items: linea() })).status).toBe(200);

    // Esto es lo que hacía la pantalla antes: reintentar con lo que
    // había en el carrito, que ya era otra cosa.
    const res = await mandarRonda({ ...base, items: [{ menuItemId: itemId, qty: 2 }] });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "round_token_conflict" });
    expect(await unidades(ticket.orderId)).toBe(1);
  });

  it("otra nota con el mismo token también da 409", async () => {
    const ticket = await abrir();
    const base = { tableId: ticket.tableId, orderId: ticket.orderId, roundToken: "token-con-nota" };
    await mandarRonda({ ...base, items: [{ menuItemId: itemId, qty: 1, notes: "sin azúcar" }] });
    const res = await mandarRonda({ ...base, items: [{ menuItemId: itemId, qty: 1, notes: "con azúcar" }] });
    expect(res.status).toBe(409);
  });
});

describe("un reintento legítimo no se cae por lo de alrededor", () => {
  beforeEach(fixture);

  it("aunque el plato se haya marcado AGOTADO entretanto", async () => {
    const ticket = await abrir();
    const cuerpo = { tableId: ticket.tableId, orderId: ticket.orderId, roundToken: "token-agotado", items: linea() };
    expect((await mandarRonda(cuerpo)).status).toBe(200);
    await db.menuItem.update({ where: { id: itemId }, data: { available: false } });

    const res = await mandarRonda(cuerpo);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ replayed: true });
    expect(await rondas(ticket.orderId)).toBe(1);
  });

  it("aunque la cuenta ya se haya COBRADO entretanto", async () => {
    const ticket = await abrir();
    const cuerpo = { tableId: ticket.tableId, orderId: ticket.orderId, roundToken: "token-cobrado", items: linea() };
    expect((await mandarRonda(cuerpo)).status).toBe(200);
    await db.order.update({ where: { id: ticket.orderId }, data: { status: "paid" } });

    const res = await mandarRonda(cuerpo);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ replayed: true });
  });
});

describe("una ronda de caja sin cobrar no avanza por ninguna ruta", () => {
  beforeEach(fixture);

  async function tiqueteConPlato() {
    const ticket = await abrir();
    await mandarRonda({ tableId: ticket.tableId, orderId: ticket.orderId, items: linea() });
    const round = await db.round.findFirstOrThrow({ where: { orderId: ticket.orderId } });
    const item = await db.orderItem.findFirstOrThrow({ where: { orderId: ticket.orderId } });
    return { ...ticket, roundId: round.id, itemId: item.id };
  }
  /** Lo que deja un cobro aprobado: la cuenta en `paid` y las rondas sueltas. */
  const pagar = (orderId: string) =>
    db.$transaction(async (tx) => {
      await activateOpenRounds(tx, orderId);
      await tx.order.update({ where: { id: orderId }, data: { status: "paid", paidAt: new Date() } });
    });

  it("cocina plato por plato: 409 sin pagar, 200 pagada", async () => {
    const t = await tiqueteConPlato();
    const toca = () =>
      tocarPlato(json({ kitchenStatus: "in_kitchen" }, "PATCH"), {
        params: Promise.resolve({ id: t.itemId }),
      });
    const no = await toca();
    expect(no.status).toBe(409);
    expect(await no.json()).toEqual({ error: "pos_round_unpaid" });
    expect((await db.round.findUniqueOrThrow({ where: { id: t.roundId } })).status).toBe("open");

    await pagar(t.orderId);
    expect((await toca()).status).toBe(200);
  });

  it("entrega plato por plato: 409 sin pagar, 200 pagada", async () => {
    const t = await tiqueteConPlato();
    const toca = () =>
      tocarPlato(json({ served: true }, "PATCH"), { params: Promise.resolve({ id: t.itemId }) });
    expect((await toca()).status).toBe(409);
    await pagar(t.orderId);
    expect((await toca()).status).toBe(200);
  });

  // Las otras dos ramas del PATCH de un plato: «apurar» y el
  // desmarcado. Las dos llegan al recálculo de la ronda, que deriva
  // placed/in_kitchen/ready y pisaba el `open` del que vive el prepago.
  it("«apurar» un plato de caja sin cobrar: 409 y la ronda sigue abierta", async () => {
    const t = await tiqueteConPlato();
    const res = await tocarPlato(json({ expedite: true }, "PATCH"), {
      params: Promise.resolve({ id: t.itemId }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "pos_round_unpaid" });
    expect((await db.round.findUniqueOrThrow({ where: { id: t.roundId } })).status).toBe("open");
  });

  it("DESMARCAR la entrega de un plato de caja sin cobrar: 409", async () => {
    const t = await tiqueteConPlato();
    const res = await tocarPlato(json({ served: false }, "PATCH"), {
      params: Promise.resolve({ id: t.itemId }),
    });
    expect(res.status).toBe(409);
    expect((await db.round.findUniqueOrThrow({ where: { id: t.roundId } })).status).toBe("open");
  });

  it("CANCELAR un plato de caja sin cobrar sí se puede", async () => {
    const t = await tiqueteConPlato();
    const res = await tocarPlato(
      json({ cancel: { kind: "cancel", reason: "se arrepintió" } }, "PATCH"),
      { params: Promise.resolve({ id: t.itemId }) },
    );
    expect(res.status).toBe(200);
    expect((await db.orderItem.findUniqueOrThrow({ where: { id: t.itemId } })).cancelledAt)
      .not.toBeNull();
  });

  it("la ronda entera: 409 sin pagar, 200 pagada", async () => {
    const t = await tiqueteConPlato();
    const toca = () =>
      tocarRonda(json({ status: "ready" }, "PATCH"), { params: Promise.resolve({ id: t.roundId }) });
    const no = await toca();
    expect(no.status).toBe(409);
    expect(await no.json()).toEqual({ error: "pos_round_unpaid" });
    expect((await db.round.findUniqueOrThrow({ where: { id: t.roundId } })).status).toBe("open");

    await pagar(t.orderId);
    expect((await toca()).status).toBe(200);
  });

  it("cancelar la ronda SÍ se puede sin pagar: un tiquete que nadie pagó se tira", async () => {
    const t = await tiqueteConPlato();
    const res = await tocarRonda(json({ status: "cancelled", reason: "se fue" }, "PATCH"), {
      params: Promise.resolve({ id: t.roundId }),
    });
    expect(res.status).toBe(200);
  });

  /**
   * La acción ANTIGUA de «servir toda la orden». Sin pagar la frena el
   * prepago; una vez pagada la frena el guard heredado de cuenta
   * cerrada, que ya estaba en main. Nunca marca servida una cuenta de
   * caja: antes del pago porque no se ha cobrado, después porque está
   * cerrada. La entrega real se hace plato por plato desde el Salón.
   */
  it("«servir toda la orden»: 409 sin pagar por prepago, 409 pagada por cuenta cerrada", async () => {
    const t = await tiqueteConPlato();
    const toca = () =>
      tocarOrden(json({ status: "served" }, "PATCH"), { params: Promise.resolve({ id: t.orderId }) });
    const no = await toca();
    expect(no.status).toBe(409);
    expect(await no.json()).toEqual({ error: "pos_round_unpaid" });
    expect((await db.order.findUniqueOrThrow({ where: { id: t.orderId } })).status).toBe("open");

    await pagar(t.orderId);
    const despues = await toca();
    expect(despues.status).toBe(409);
    // El código heredado de «la cuenta ya está cerrada», no el del POS.
    expect(await despues.json()).not.toEqual({ error: "pos_round_unpaid" });
    expect((await db.order.findUniqueOrThrow({ where: { id: t.orderId } })).status).toBe("paid");
  });

  it("PARIDAD: en una mesa del salón las tres rutas siguen igual", async () => {
    await mandarRonda({ tableId: salonTableId, items: linea() });
    const order = await db.order.findFirstOrThrow({ where: { tableId: salonTableId } });
    const round = await db.round.findFirstOrThrow({ where: { orderId: order.id } });
    const item = await db.orderItem.findFirstOrThrow({ where: { orderId: order.id } });

    expect((await tocarPlato(json({ kitchenStatus: "in_kitchen" }, "PATCH"), {
      params: Promise.resolve({ id: item.id }),
    })).status).toBe(200);
    expect((await tocarRonda(json({ status: "ready" }, "PATCH"), {
      params: Promise.resolve({ id: round.id }),
    })).status).toBe(200);
    expect((await tocarOrden(json({ status: "served" }, "PATCH"), {
      params: Promise.resolve({ id: order.id }),
    })).status).toBe(200);
  });
});

describe("un tiquete de caja VACÍO no frena el cierre de turno", () => {
  beforeEach(fixture);
  const desde = () => new Date(Date.now() - 60 * 60 * 1000);

  it("el residuo de una apertura perdida no cuenta como cuenta abierta", async () => {
    const ticket = await abrir();
    const abiertas = await listOpenOrders(scope.restaurantId, desde());
    expect(abiertas.map((o) => o.id)).not.toContain(ticket.orderId);
  });

  it("con comida pedida sigue frenando, como hoy", async () => {
    const ticket = await abrir();
    await mandarRonda({ tableId: ticket.tableId, orderId: ticket.orderId, items: linea() });
    const abiertas = await listOpenOrders(scope.restaurantId, desde());
    expect(abiertas.map((o) => o.id)).toContain(ticket.orderId);
  });

  it("PARIDAD: una mesa del salón vacía sigue contando igual que antes", async () => {
    const order = await db.order.create({
      data: {
        restaurantId: scope.restaurantId,
        tableId: salonTableId,
        status: "open",
        shortCode: randomUUID().slice(0, 6),
      },
    });
    const abiertas = await listOpenOrders(scope.restaurantId, desde());
    expect(abiertas.map((o) => o.id)).toContain(order.id);
  });
});

describe("la huella del intento no depende del catálogo", () => {
  beforeEach(fixture);

  /** El falso 200: «A» y «B» frente a una opción llamada «A|B». */
  it("dos opciones y una llamada «A|B» NO son el mismo intento", async () => {
    const conOpciones = await db.menuItem.create({
      data: {
        restaurantId: scope.restaurantId,
        categoryId: (await db.category.findFirstOrThrow({ where: { restaurantId: scope.restaurantId } })).id,
        name: "Capuchino",
        priceCents: 700_000,
        modifiers: [
          {
            id: "g", label: "Extras", type: "checkbox",
            opts: [{ label: "A" }, { label: "B" }, { label: "A|B", priceDeltaCents: 200_000 }],
          },
        ],
      },
    });
    const ticket = await abrir();
    const base = { tableId: ticket.tableId, orderId: ticket.orderId, roundToken: "token-opciones" };
    const dos = await mandarRonda({
      ...base,
      items: [{ menuItemId: conOpciones.id, qty: 1, selections: { g: ["A", "B"] } }],
    });
    expect(dos.status).toBe(200);

    const una = await mandarRonda({
      ...base,
      items: [{ menuItemId: conOpciones.id, qty: 1, selections: { g: ["A|B"] } }],
    });
    expect(una.status).toBe(409);
    expect(await una.json()).toMatchObject({ error: "round_token_conflict" });
  });

  /** El falso 409: borrar el plato dejaba `menuItemId` en null. */
  it("un reintento sigue valiendo aunque borren el plato del menú", async () => {
    const ticket = await abrir();
    const cuerpo = { tableId: ticket.tableId, orderId: ticket.orderId, roundToken: "token-borrado", items: linea() };
    expect((await mandarRonda(cuerpo)).status).toBe(200);

    await db.orderItem.updateMany({ where: { menuItemId: itemId }, data: { menuItemId: null } });
    await db.menuItem.delete({ where: { id: itemId } });

    const res = await mandarRonda(cuerpo);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ replayed: true });
    expect(await rondas(ticket.orderId)).toBe(1);
  });
});

describe("PARIDAD: un token mal formado no rompe una mesa del salón", () => {
  beforeEach(fixture);

  // `origin/main` ni miraba el campo. Validarlo en el esquema hacía que
  // una mesa —y un comercio con la caja apagada— respondiera 400.
  it.each([
    ["corto", "abc"],
    ["nulo", null],
    ["objeto", { a: 1 }],
    ["de 65 caracteres", "x".repeat(65)],
  ])("un token %s en mesa 7 sigue dando 200", async (_etiqueta, roundToken) => {
    const res = await mandarRonda({ tableId: salonTableId, roundToken, items: linea() });
    expect(res.status).toBe(200);
    const round = await db.round.findFirstOrThrow({ where: { order: { tableId: salonTableId } } });
    expect(round.clientToken).toBeNull();
    expect(round.clientBodyHash).toBeNull();
  });

  it("pero en un tiquete de caja sí se exige la forma", async () => {
    const ticket = await abrir();
    const res = await mandarRonda({
      tableId: ticket.tableId, orderId: ticket.orderId, roundToken: "abc", items: linea(),
    });
    expect(res.status).toBe(400);
  });
});

describe("un tiquete de caja no se traslada", () => {
  beforeEach(fixture);

  async function tiqueteConPlato() {
    const ticket = await abrir();
    await mandarRonda({ tableId: ticket.tableId, orderId: ticket.orderId, items: linea() });
    const item = await db.orderItem.findFirstOrThrow({ where: { orderId: ticket.orderId } });
    return { ...ticket, itemId: item.id };
  }

  it("un plato NO sale de una fila `pos`", async () => {
    const t = await tiqueteConPlato();
    const res = await moverPlato(json({ targetTableId: salonTableId }), {
      params: Promise.resolve({ id: t.itemId }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "pos_move_not_allowed" });
    expect((await db.orderItem.findUniqueOrThrow({ where: { id: t.itemId } })).orderId)
      .toBe(t.orderId);
  });

  it("y tampoco ENTRA uno a una fila `pos`", async () => {
    const t = await tiqueteConPlato();
    await mandarRonda({ tableId: salonTableId, items: linea() });
    const delSalon = await db.orderItem.findFirstOrThrow({
      where: { order: { tableId: salonTableId } },
    });
    const res = await moverPlato(json({ targetTableId: t.tableId }), {
      params: Promise.resolve({ id: delSalon.id }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "pos_move_not_allowed" });
  });

  it("la cuenta entera tampoco cambia de mesa", async () => {
    const t = await tiqueteConPlato();
    const res = await moverCuenta(json({ targetTableId: salonTableId }), {
      params: Promise.resolve({ id: t.orderId }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "pos_move_not_allowed" });
    expect((await db.order.findUniqueOrThrow({ where: { id: t.orderId } })).tableId)
      .toBe(t.tableId);
  });

  it("ni una cuenta del salón se muda a una fila `pos`", async () => {
    const t = await abrir();
    await mandarRonda({ tableId: salonTableId, items: linea() });
    const delSalon = await db.order.findFirstOrThrow({ where: { tableId: salonTableId } });
    const res = await moverCuenta(json({ targetTableId: t.tableId }), {
      params: Promise.resolve({ id: delSalon.id }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "pos_move_not_allowed" });
  });

  it("PARIDAD: entre dos mesas del salón el traslado sigue funcionando", async () => {
    const otra = await db.table.create({
      data: { restaurantId: scope.restaurantId, number: 8, qrToken: randomUUID() },
    });
    await mandarRonda({ tableId: salonTableId, items: linea() });
    const cuenta = await db.order.findFirstOrThrow({ where: { tableId: salonTableId } });
    const res = await moverCuenta(json({ targetTableId: otra.id }), {
      params: Promise.resolve({ id: cuenta.id }),
    });
    expect(res.status).toBe(200);
    expect((await db.order.findUniqueOrThrow({ where: { id: cuenta.id } })).tableId).toBe(otra.id);
  });
});

describe("el importe vigente que la caja consulta antes de cobrar", () => {
  beforeEach(fixture);

  const total = (orderId: string) =>
    (totalTiquete as unknown as (r: Request) => Promise<Response>)(
      new Request(`http://x/api/operator/pos/tickets?orderId=${orderId}`),
    );

  it("es el mismo número que el checkout va a pedir", async () => {
    const ticket = await abrir();
    await mandarRonda({ tableId: ticket.tableId, orderId: ticket.orderId, items: linea() });
    const res = await total(ticket.orderId);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { outstandingCents: number; itemCount: number };

    // La misma cuenta que arma PayFlow para el cliente: subtotal +
    // impuesto − descuento, menos la comida ya pagada.
    const order = await db.order.findUniqueOrThrow({
      where: { id: ticket.orderId },
      include: { payments: true },
    });
    const neto = Math.max(0, order.subtotalCents + order.taxCents - order.discountCents);
    const pagado = order.payments
      .filter((p) => p.status === "approved")
      .reduce((s, p) => s + p.amountCents - p.tipCents, 0);
    expect(body.outstandingCents).toBe(Math.max(0, neto - pagado));
    expect(body.itemCount).toBe(1);
  });

  it("con un pago parcial CON PROPINA descuenta sólo la comida", async () => {
    const ticket = await abrir();
    await mandarRonda({
      tableId: ticket.tableId, orderId: ticket.orderId,
      items: [{ menuItemId: itemId, qty: 2 }],
    });
    // 560.000 de comida. Se abona 110.000: 100.000 de comida y 10.000
    // de propina. Debe quedar faltando 460.000, no 450.000.
    await db.payment.create({
      data: {
        orderId: ticket.orderId, amountCents: 110_000, tipCents: 10_000,
        method: "cash", status: "approved",
      },
    });
    const body = (await (await total(ticket.orderId)).json()) as { outstandingCents: number };
    expect(body.outstandingCents).toBe(460_000);
  });

  it("sube cuando otra caja le agrega un café a la misma cuenta", async () => {
    const ticket = await abrir();
    await mandarRonda({ tableId: ticket.tableId, orderId: ticket.orderId, items: linea() });
    const antes = (await (await total(ticket.orderId)).json()) as { outstandingCents: number };
    await mandarRonda({ tableId: ticket.tableId, orderId: ticket.orderId, items: linea() });
    const despues = (await (await total(ticket.orderId)).json()) as { outstandingCents: number };
    expect(despues.outstandingCents).toBe(antes.outstandingCents + 280_000);
  });

  it("sube cuando cambia el precio del plato entre marcar y guardar", async () => {
    const ticket = await abrir();
    await db.menuItem.update({ where: { id: itemId }, data: { priceCents: 420_000 } });
    await mandarRonda({ tableId: ticket.tableId, orderId: ticket.orderId, items: linea() });
    const body = (await (await total(ticket.orderId)).json()) as { outstandingCents: number };
    expect(body.outstandingCents).toBe(420_000);
  });

  it("una mesa del salón no se consulta por acá", async () => {
    await mandarRonda({ tableId: salonTableId, items: linea() });
    const order = await db.order.findFirstOrThrow({ where: { tableId: salonTableId } });
    const res = await total(order.id);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "not_a_pos_ticket" });
  });

  it("con la caja apagada, tampoco", async () => {
    const ticket = await abrir();
    await db.restaurant.update({
      where: { id: scope.restaurantId },
      data: { posEnabled: false },
    });
    expect((await total(ticket.orderId)).status).toBe(404);
  });

  it("de otro comercio, no existe", async () => {
    const ticket = await abrir();
    const otro = await fixture();
    const res = await total(ticket.orderId);
    expect(res.status).toBe(404);
    expect(otro.id).not.toBe(scope.restaurantId === otro.id ? "" : otro.id);
  });
});

describe("el token se busca ANTES de mirar si la cuenta sigue abierta", () => {
  beforeEach(fixture);

  /**
   * Es lo que hace seguro devolver el lote al carrito con
   * `order_closed`: si el envío perdido SÍ se guardó, el reintento
   * recibe 200 de replay aunque entretanto se haya cobrado la cuenta.
   */
  it("respuesta perdida + cuenta cobrada → el reintento da 200 replay", async () => {
    const ticket = await abrir();
    const cuerpo = {
      tableId: ticket.tableId, orderId: ticket.orderId,
      roundToken: "token-cobrado-entretanto", items: linea(),
    };
    expect((await mandarRonda(cuerpo)).status).toBe(200);
    // La otra caja cobra esa cuenta.
    await db.order.update({ where: { id: ticket.orderId }, data: { status: "paid" } });

    const res = await mandarRonda(cuerpo);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ replayed: true });
    expect(await rondas(ticket.orderId)).toBe(1);
  });

  it("y el inverso: token NUEVO sobre una cuenta cerrada → order_closed", async () => {
    const ticket = await abrir();
    await db.order.update({ where: { id: ticket.orderId }, data: { status: "paid" } });
    const res = await mandarRonda({
      tableId: ticket.tableId, orderId: ticket.orderId,
      roundToken: "token-que-nadie-guardo", items: linea(),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "order_closed" });
  });

  it("cancelada también: el replay manda sobre el estado de la cuenta", async () => {
    const ticket = await abrir();
    const cuerpo = {
      tableId: ticket.tableId, orderId: ticket.orderId,
      roundToken: "token-cancelada", items: linea(),
    };
    await mandarRonda(cuerpo);
    await db.order.update({ where: { id: ticket.orderId }, data: { status: "cancelled" } });
    const res = await mandarRonda(cuerpo);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ replayed: true });
  });
});

describe("la marca del protocolo: sólo la lleva lo que vio el token", () => {
  beforeEach(fixture);

  const cuerpo = (ticket: { tableId: string; orderId: string }, over = {}) => ({
    tableId: ticket.tableId, orderId: ticket.orderId,
    roundToken: "token-de-la-marca", items: linea(), ...over,
  });

  // `final` = lo que ya no puede cambiar. `attempt` = un rechazo que
  // depende de un estado mutable: lo vio el token, pero no promete que
  // el intento anterior no vaya a confirmar después.
  it("la creación, el replay y el conflicto son FINAL", async () => {
    const ticket = await abrir();
    const creada = await mandarRonda(cuerpo(ticket));
    expect(await creada.json()).toMatchObject({ tokenChecked: "final" });

    const replay = await mandarRonda(cuerpo(ticket));
    expect(await replay.json()).toMatchObject({ tokenChecked: "final", replayed: true });

    const conflicto = await mandarRonda(cuerpo(ticket, { items: [{ menuItemId: itemId, qty: 2 }] }));
    expect(conflicto.status).toBe(409);
    expect(await conflicto.json()).toMatchObject({ tokenChecked: "final" });
  });

  it("un plato agotado también: se mira DESPUÉS del token", async () => {
    const ticket = await abrir();
    await db.menuItem.update({ where: { id: itemId }, data: { available: false } });
    const res = await mandarRonda(cuerpo(ticket));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid items", tokenChecked: "attempt" });
  });

  it("la cuenta cerrada, con un token que nadie guardó, también", async () => {
    const ticket = await abrir();
    await db.order.update({ where: { id: ticket.orderId }, data: { status: "paid" } });
    const res = await mandarRonda(cuerpo(ticket));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "order_closed", tokenChecked: "attempt" });
  });

  it("la factura ya emitida: rechazo definitivo CON marca", async () => {
    const ticket = await abrir();
    await mandarRonda(cuerpo(ticket, { roundToken: "token-previo" }));
    await db.simpleInvoice.create({
      data: {
        orderId: ticket.orderId, restaurantId: scope.restaurantId,
        invoiceNumber: 1, snapshot: {}, totalCents: 280_000,
      },
    });
    const res = await mandarRonda(cuerpo(ticket));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "order_invoiced", tokenChecked: "attempt" });
  });

  it("lo que sale ANTES del token NO la lleva", async () => {
    const ticket = await abrir();
    // La política de la caja: el comercio apagado sale antes.
    await db.restaurant.update({
      where: { id: scope.restaurantId }, data: { posEnabled: false },
    });
    const apagada = await mandarRonda(cuerpo(ticket));
    expect(apagada.status).toBe(404);
    expect(await apagada.json()).toEqual({ error: "pos_disabled" });

    await db.restaurant.update({
      where: { id: scope.restaurantId }, data: { posEnabled: true },
    });
    scope.role = "mesero";
    const sinPermiso = await mandarRonda(cuerpo(ticket));
    expect(sinPermiso.status).toBe(403);
    expect(await sinPermiso.json()).toEqual({ error: "forbidden" });
  });

  it("PARIDAD: una mesa del salón nunca la lleva", async () => {
    const res = await mandarRonda({ tableId: salonTableId, items: linea() });
    expect(await res.json()).not.toHaveProperty("tokenChecked");
  });
});

describe("el importe vigente se reconcilia como el checkout", () => {
  beforeEach(fixture);

  const total = (orderId: string) =>
    (totalTiquete as unknown as (r: Request) => Promise<Response>)(
      new Request(`http://x/api/operator/pos/tickets?orderId=${orderId}`),
    );

  /** El agregado guardado puede estar desfasado; el checkout lo sana. */
  it("con un subtotal almacenado desfasado, devuelve el de las líneas vivas", async () => {
    const ticket = await abrir();
    await mandarRonda({ tableId: ticket.tableId, orderId: ticket.orderId, items: linea() });
    // Alguien dejó el agregado en $4.000 con líneas por $2.800.
    await db.order.update({
      where: { id: ticket.orderId },
      data: { subtotalCents: 400_000, totalCents: 400_000 },
    });
    const body = (await (await total(ticket.orderId)).json()) as { outstandingCents: number };
    expect(body.outstandingCents).toBe(280_000);

    // Y es lo mismo que deja el saneo que corre al abrir el checkout.
    const sanado = await syncOrderSubtotalFromLiveItems(ticket.orderId);
    expect(sanado.subtotalCents).toBe(280_000);
  });

  it("una ronda cancelada deja de contar, igual que en el checkout", async () => {
    const ticket = await abrir();
    await mandarRonda({ tableId: ticket.tableId, orderId: ticket.orderId, items: linea() });
    await mandarRonda({ tableId: ticket.tableId, orderId: ticket.orderId, items: linea() });
    const ronda = await db.round.findFirstOrThrow({
      where: { orderId: ticket.orderId }, orderBy: { seq: "asc" },
    });
    await db.round.update({ where: { id: ronda.id }, data: { status: "cancelled" } });

    const body = (await (await total(ticket.orderId)).json()) as { outstandingCents: number };
    expect(body.outstandingCents).toBe(280_000);
    expect((await syncOrderSubtotalFromLiveItems(ticket.orderId)).subtotalCents).toBe(280_000);
  });

  it("con descuento del cliente, el porcentaje se aplica al subtotal entero", async () => {
    const ticket = await abrir();
    await db.order.update({ where: { id: ticket.orderId }, data: { discountPct: 10 } });
    await mandarRonda({
      tableId: ticket.tableId, orderId: ticket.orderId,
      items: [{ menuItemId: itemId, qty: 2 }],
    });
    const body = (await (await total(ticket.orderId)).json()) as { outstandingCents: number };
    expect(body.outstandingCents).toBe(504_000);
  });
});

describe("descartar es idempotente", () => {
  beforeEach(fixture);

  it("descartar dos veces responde 200 las dos", async () => {
    const ticket = await abrir();
    expect((await descartarTiquete(json({ orderId: ticket.orderId }, "DELETE"))).status).toBe(200);
    // La respuesta del primero se perdió y el cajero reintentó.
    const segundo = await descartarTiquete(json({ orderId: ticket.orderId }, "DELETE"));
    expect(segundo.status).toBe(200);
    expect((await db.order.findUniqueOrThrow({ where: { id: ticket.orderId } })).status)
      .toBe("cancelled");
  });

  it("pero una cuenta CON comida sigue sin descartarse", async () => {
    const ticket = await abrir();
    await mandarRonda({ tableId: ticket.tableId, orderId: ticket.orderId, items: linea() });
    const res = await descartarTiquete(json({ orderId: ticket.orderId }, "DELETE"));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "ticket_not_empty" });
  });
});

describe("el token se consulta ANTES que el estado, dentro del lock", () => {
  beforeEach(fixture);

  /**
   * La intercalación de Codex, con barrera y sin `sleep`: mientras una
   * llamada espera el lock de la cuenta, el intento anterior confirma su
   * ronda Y la cuenta se cierra. Si el handler mirara primero el estado,
   * respondería `order_closed` contradiciendo una ronda que SÍ quedó.
   */
  it("una ronda confirmada mientras se esperaba el lock gana al estado", async () => {
    const ticket = await abrir();
    const items = linea();
    const token = "token-intercalado";
    const hash = roundBodyHash(items);

    let soltar: () => void = () => {};
    const puerta = new Promise<void>((r) => { soltar = r; });
    let bloqueado: () => void = () => {};
    const yaBloqueado = new Promise<void>((r) => { bloqueado = r; });

    // La barrera: una transacción que toma el lock de la cuenta, mete
    // la ronda del intento anterior y la cierra, y recién ahí suelta.
    const barrera = db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${ticket.orderId} FOR UPDATE`;
        bloqueado();
        await puerta;
        await tx.round.create({
          data: {
            orderId: ticket.orderId, seq: 1, status: "open",
            clientToken: token, clientBodyHash: hash,
          },
        });
        await tx.order.update({
          where: { id: ticket.orderId }, data: { status: "paid" },
        });
      },
      { timeout: 20_000 },
    );

    await yaBloqueado;
    const llamada = mandarRonda({
      tableId: ticket.tableId, orderId: ticket.orderId, roundToken: token, items,
    });
    // Se le da tiempo a llegar al lock y quedarse esperando.
    await new Promise((r) => setTimeout(r, 200));
    soltar();
    await barrera;

    const res = await llamada;
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ replayed: true, tokenChecked: "final" });
    // Y no se creó una segunda ronda.
    expect(await rondas(ticket.orderId)).toBe(1);
  }, 30_000);

  it("si el token NO está, el estado sí manda: order_closed con attempt", async () => {
    const ticket = await abrir();
    await db.order.update({ where: { id: ticket.orderId }, data: { status: "paid" } });
    const res = await mandarRonda({
      tableId: ticket.tableId, orderId: ticket.orderId,
      roundToken: "token-sin-ronda", items: linea(),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "order_closed", tokenChecked: "attempt" });
  });
});

describe("lo que la caja enseña son las líneas VIVAS", () => {
  beforeEach(fixture);

  it("una ronda cancelada no cuenta en el importe ni en las unidades", async () => {
    const ticket = await abrir();
    await mandarRonda({ tableId: ticket.tableId, orderId: ticket.orderId, items: linea() });
    const ronda = await db.round.findFirstOrThrow({ where: { orderId: ticket.orderId } });
    await db.round.update({ where: { id: ronda.id }, data: { status: "cancelled" } });

    const res = await (totalTiquete as unknown as (r: Request) => Promise<Response>)(
      new Request(`http://x/api/operator/pos/tickets?orderId=${ticket.orderId}`),
    );
    const body = (await res.json()) as { outstandingCents: number; itemCount: number };
    expect(body.outstandingCents).toBe(0);
    expect(body.itemCount).toBe(0);
  });
});

describe("repetir el descarte no duplica la auditoría", () => {
  beforeEach(fixture);

  it("sólo la transición a cancelada deja rastro", async () => {
    const ticket = await abrir();
    audit.mockClear();
    expect((await descartarTiquete(json({ orderId: ticket.orderId }, "DELETE"))).status).toBe(200);
    // La respuesta del primero se perdió y el cajero reintentó.
    expect((await descartarTiquete(json({ orderId: ticket.orderId }, "DELETE"))).status).toBe(200);
    const descartes = audit.mock.calls.filter(
      (c) => c[0]?.kind === "order.pos_ticket.discard",
    );
    expect(descartes).toHaveLength(1);
  });
});
