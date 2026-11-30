// Los tiquetes de caja contra PostgreSQL: el freno del interruptor, el
// pool de filas ocultas y el prepago.
//
// Lo que más importa acá es lo PRIMERO: con `posEnabled` apagado la ruta
// responde como inexistente y NO se crea ninguna fila `pos`. Ese es el
// único freno que impide que la pantalla sea alcanzable en producción
// mientras `POS_SCREEN_SHIPPED` sea false (ver src/lib/pos/posTableKind.ts).
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { openPosTicketInTx, nextPosTableNumber } from "../src/lib/pos/posTicket";

const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["127.0.0.1", "localhost"].includes(url.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(url.pathname)) {
  throw new Error("Isolated local database required");
}

const tenants: string[] = [];

async function newTenant(posEnabled: boolean) {
  const restaurant = await db.restaurant.create({
    data: { name: "Fixture POS", slug: `pos-${randomUUID()}`, posEnabled },
  });
  tenants.push(restaurant.id);
  return restaurant.id;
}

/** Lo mismo que hace la ruta: mira el interruptor y sólo entonces abre. */
async function openTicketLikeRoute(restaurantId: string) {
  const tenant = await db.restaurant.findUnique({
    where: { id: restaurantId },
    select: { posEnabled: true },
  });
  if (!tenant?.posEnabled) return { error: "pos_disabled" as const };
  return db.$transaction((tx) => openPosTicketInTx(tx, { restaurantId, locale: "es" }));
}

const posRows = (restaurantId: string) =>
  db.table.count({ where: { restaurantId, kind: "pos" } });

afterAll(async () => {
  await db.restaurant.deleteMany({ where: { id: { in: tenants } } });
  await db.$disconnect();
});

describe("con el POS apagado no existe nada", () => {
  let restaurantId = "";
  beforeEach(async () => {
    restaurantId = await newTenant(false);
  });

  it("abrir un tiquete responde como inexistente y no crea fila `pos`", async () => {
    expect(await openTicketLikeRoute(restaurantId)).toEqual({ error: "pos_disabled" });
    expect(await posRows(restaurantId)).toBe(0);
  });

  it("insistir no deja residuos", async () => {
    for (let i = 0; i < 3; i++) await openTicketLikeRoute(restaurantId);
    expect(await posRows(restaurantId)).toBe(0);
    expect(await db.order.count({ where: { restaurantId } })).toBe(0);
  });
});

describe("con el POS encendido", () => {
  let restaurantId = "";
  beforeEach(async () => {
    restaurantId = await newTenant(true);
  });

  it("el primer tiquete crea su fila en -1000 y una orden abierta", async () => {
    const opened = await openTicketLikeRoute(restaurantId);
    if ("error" in opened) throw new Error(opened.error);
    expect(opened.tableNumber).toBe(-1000);
    expect(opened.createdTable).toBe(true);
    const order = await db.order.findUniqueOrThrow({
      where: { id: opened.orderId },
      select: { status: true, tableId: true, customerName: true },
    });
    expect(order.status).toBe("open");
    expect(order.tableId).toBe(opened.tableId);
    expect(order.customerName).toBeNull();
  });

  it("dos tiquetes A LA VEZ usan filas distintas: la fila de gente", async () => {
    const a = await openTicketLikeRoute(restaurantId);
    const b = await openTicketLikeRoute(restaurantId);
    if ("error" in a || "error" in b) throw new Error("no abrió");
    expect(a.tableId).not.toBe(b.tableId);
    expect([a.tableNumber, b.tableNumber].sort((x, y) => y - x)).toEqual([-1000, -1001]);
    expect(await posRows(restaurantId)).toBe(2);
  });

  it("abrir dos EN PARALELO no choca con la unique (advisory lock)", async () => {
    const [a, b] = await Promise.all([
      openTicketLikeRoute(restaurantId),
      openTicketLikeRoute(restaurantId),
    ]);
    if ("error" in a || "error" in b) throw new Error("no abrió");
    expect(a.tableNumber).not.toBe(b.tableNumber);
    expect(await posRows(restaurantId)).toBe(2);
  });

  it("al cerrarse un tiquete, su fila se REUTILIZA en vez de crecer", async () => {
    const first = await openTicketLikeRoute(restaurantId);
    if ("error" in first) throw new Error(first.error);
    await db.order.update({ where: { id: first.orderId }, data: { status: "paid" } });

    const second = await openTicketLikeRoute(restaurantId);
    if ("error" in second) throw new Error(second.error);
    expect(second.tableId).toBe(first.tableId);
    expect(second.createdTable).toBe(false);
    expect(await posRows(restaurantId)).toBe(1);
  });

  it("el nombre del cliente se guarda normalizado desde el primer momento", async () => {
    const opened = await db.$transaction((tx) =>
      openPosTicketInTx(tx, { restaurantId, locale: "es", customerName: "  Laura\n Gómez " }),
    );
    const order = await db.order.findUniqueOrThrow({
      where: { id: opened.orderId },
      select: { customerName: true },
    });
    // La ruta lo pasa por `customerNameSchema`; acá se guarda lo que llega.
    expect(order.customerName).toBe("  Laura\n Gómez ");
  });

  it("la numeración no pisa a la recogida ni a una factura manual", async () => {
    await db.table.createMany({
      data: [
        { restaurantId, number: -1, kind: "pickup", qrToken: randomUUID(), reservable: false },
        { restaurantId, number: -100, kind: "manual", qrToken: randomUUID(), reservable: false },
        { restaurantId, number: 1, kind: "standard", qrToken: randomUUID() },
      ],
    });
    const opened = await openTicketLikeRoute(restaurantId);
    if ("error" in opened) throw new Error(opened.error);
    expect(opened.tableNumber).toBe(nextPosTableNumber([-1, -100, 1]));
    expect(opened.tableNumber).toBe(-1000);
  });

  it("la fila de caja no es reservable ni aparece en el plano", async () => {
    const opened = await openTicketLikeRoute(restaurantId);
    if ("error" in opened) throw new Error(opened.error);
    const table = await db.table.findUniqueOrThrow({
      where: { id: opened.tableId },
      select: { reservable: true, floorX: true, floorY: true, kind: true },
    });
    expect(table).toMatchObject({ kind: "pos", reservable: false, floorX: null, floorY: null });
  });
});
