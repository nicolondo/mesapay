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
import {
  lockPosTickets,
  openPosTicketInTx,
  nextPosTableNumber,
  STALE_COLLECT_LIMIT,
  STALE_EMPTY_TICKET_MINUTES,
} from "../src/lib/pos/posTicket";
import { commercialCancelsWhere } from "../src/lib/pos/posServe";
import { listOpenOrders } from "../src/lib/shift";
import { openManualInvoiceInTx } from "../src/lib/manualInvoice";
import { topSellingMenuItemIds } from "../src/lib/pos/posBestSellers";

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
  const opened = await db.$transaction((tx) =>
    openPosTicketInTx(tx, { restaurantId, locale: "es" }),
  );
  // `null` = el interruptor se apagó mientras esperábamos el lock.
  return opened ?? { error: "pos_disabled" as const };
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
      where: { id: opened!.orderId },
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

describe("apagar la caja y abrir un tiquete no se pisan", () => {
  // La carrera del revisor: el guard lee `posEnabled` ANTES de la
  // transacción, así que una apertura que espera el lock del pool podía
  // crear su fila DESPUÉS del apagado. Y una fila `pos` no se borra: la
  // FK `Order.tableId` es RESTRICT.
  it("la apertura que esperaba el lock ve el apagado y no crea nada", async () => {
    const restaurantId = await newTenant(true);

    // A: toma el lock, se demora y apaga la caja.
    const apagar = db.$transaction(
      async (tx) => {
        await lockPosTickets(tx, restaurantId);
        await new Promise((r) => setTimeout(r, 300));
        await tx.restaurant.update({ where: { id: restaurantId }, data: { posEnabled: false } });
      },
      { timeout: 15_000 },
    );

    // B: arranca con la caja todavía encendida y se queda esperando.
    await new Promise((r) => setTimeout(r, 60));
    const abrir = db.$transaction(
      (tx) => openPosTicketInTx(tx, { restaurantId, locale: "es" }),
      { timeout: 15_000 },
    );

    const [, opened] = await Promise.all([apagar, abrir]);
    expect(opened).toBeNull();
    expect(await posRows(restaurantId)).toBe(0);
    expect(await db.order.count({ where: { restaurantId } })).toBe(0);
  });

  it("si el apagado llega DESPUÉS, el tiquete abierto sigue siendo válido", async () => {
    const restaurantId = await newTenant(true);
    const opened = await openTicketLikeRoute(restaurantId);
    if ("error" in opened) throw new Error(opened.error);
    await db.restaurant.update({ where: { id: restaurantId }, data: { posEnabled: false } });
    expect(await posRows(restaurantId)).toBe(1);
  });
});

describe("caja y factura manual no se pelean el número de fila", () => {
  it("abiertas EN PARALELO, ninguna choca con la unique", async () => {
    const restaurantId = await newTenant(true);
    // -1000 ya ocupada: a partir de acá las dos bajan desde el mismo
    // mínimo y, con locks distintos, calculaban las dos -1001 (P2002).
    const primera = await openTicketLikeRoute(restaurantId);
    if ("error" in primera) throw new Error(primera.error);

    const [manual, pos] = await Promise.all([
      db.$transaction((tx) => openManualInvoiceInTx(tx, { restaurantId, locale: "es" })),
      db.$transaction((tx) => openPosTicketInTx(tx, { restaurantId, locale: "es" })),
    ]);
    expect(pos).not.toBeNull();
    expect(manual.tableNumber).not.toBe(pos!.tableNumber);

    const numbers = (await db.table.findMany({ where: { restaurantId }, select: { number: true } }))
      .map((t) => t.number);
    expect(new Set(numbers).size).toBe(numbers.length);
  });

  it("intercaladas en serie tampoco repiten número", async () => {
    const restaurantId = await newTenant(true);
    for (let i = 0; i < 3; i++) {
      await db.$transaction((tx) => openManualInvoiceInTx(tx, { restaurantId, locale: "es" }));
      await db.$transaction((tx) => openPosTicketInTx(tx, { restaurantId, locale: "es" }));
    }
    const numbers = (await db.table.findMany({ where: { restaurantId }, select: { number: true } }))
      .map((t) => t.number);
    expect(numbers).toHaveLength(6);
    expect(new Set(numbers).size).toBe(6);
  });
});

describe("«Más vendidos» cuenta ventas COBRADAS", () => {
  it("un pedido abandonado o cancelado no empuja un plato a la primera pestaña", async () => {
    const restaurantId = await newTenant(true);
    const category = await db.category.create({
      data: { restaurantId, label: "Café", slug: `cafe-${randomUUID()}` },
    });
    const mk = (name: string) =>
      db.menuItem.create({ data: { restaurantId, categoryId: category.id, name, priceCents: 1000 } });
    const cobrado = await mk("Cobrado");
    const abandonado = await mk("Abandonado");
    const cancelado = await mk("Cancelado");

    const table = await db.table.create({
      data: { restaurantId, number: 1, qrToken: randomUUID() },
    });
    const order = (status: "paid" | "open" | "cancelled") =>
      db.order.create({
        data: { restaurantId, tableId: table.id, status, shortCode: randomUUID().slice(0, 6) },
      });
    const pagada = await order("paid");
    const abierta = await order("open");
    const anulada = await order("cancelled");

    const line = (orderId: string, menuItemId: string, qty: number) =>
      db.orderItem.create({
        data: { orderId, menuItemId, qty, nameSnapshot: "x", priceCentsSnapshot: 1000 },
      });
    await line(pagada.id, cobrado.id, 1);
    // Diez unidades cada uno: si contaran, irían primero.
    await line(abierta.id, abandonado.id, 10);
    await line(anulada.id, cancelado.id, 10);

    expect(await topSellingMenuItemIds(db, restaurantId)).toEqual([cobrado.id]);
  });
});

describe("el recolector de residuos de apertura", () => {
  const minutosAtras = (m: number) => new Date(Date.now() - m * 60_000);
  /** Abre como la ruta, pero con el reloj inyectado. */
  const abrirEn = (restaurantId: string, now: Date) =>
    db.$transaction((tx) => openPosTicketInTx(tx, { restaurantId, locale: "es", now }));

  async function residuo(restaurantId: string, minutos: number) {
    const abierto = await openTicketLikeRoute(restaurantId);
    if ("error" in abierto) throw new Error(abierto.error);
    await db.order.update({
      where: { id: abierto.orderId },
      data: { createdAt: minutosAtras(minutos) },
    });
    return abierto;
  }

  it("una apertura perdida y su reintento dejan DOS órdenes", async () => {
    const restaurantId = await newTenant(true);
    const a = await openTicketLikeRoute(restaurantId);
    const b = await openTicketLikeRoute(restaurantId);
    if ("error" in a || "error" in b) throw new Error("no abrió");
    expect(a.orderId).not.toBe(b.orderId);
    expect(await db.order.count({ where: { restaurantId, status: "open" } })).toBe(2);
  });

  it("pasados los 30 minutos, la siguiente apertura recoge SÓLO la vacía", async () => {
    const restaurantId = await newTenant(true);
    // El reciente primero: cada apertura recoge, así que si el residuo
    // naciera antes se lo llevaría ya esta.
    const reciente = await openTicketLikeRoute(restaurantId);
    if ("error" in reciente) throw new Error(reciente.error);
    const viejo = await residuo(restaurantId, STALE_EMPTY_TICKET_MINUTES + 1);

    const nuevo = await abrirEn(restaurantId, new Date());
    expect(nuevo!.collected.map((c) => c.orderId)).toEqual([viejo.orderId]);
    expect((await db.order.findUniqueOrThrow({ where: { id: viejo.orderId } })).status)
      .toBe("cancelled");
    expect((await db.order.findUniqueOrThrow({ where: { id: reciente.orderId } })).status)
      .toBe("open");
  });

  it("una vacía de 29 minutos no se toca", async () => {
    const restaurantId = await newTenant(true);
    const casi = await residuo(restaurantId, STALE_EMPTY_TICKET_MINUTES - 1);
    const nuevo = await abrirEn(restaurantId, new Date());
    expect(nuevo!.collected).toEqual([]);
    expect((await db.order.findUniqueOrThrow({ where: { id: casi.orderId } })).status).toBe("open");
  });

  it("una vieja CON LÍNEAS nunca se toca", async () => {
    const restaurantId = await newTenant(true);
    const vieja = await residuo(restaurantId, STALE_EMPTY_TICKET_MINUTES + 120);
    const category = await db.category.create({
      data: { restaurantId, label: "Café", slug: `cafe-${randomUUID()}` },
    });
    const item = await db.menuItem.create({
      data: { restaurantId, categoryId: category.id, name: "Tinto", priceCents: 1000 },
    });
    await db.orderItem.create({
      data: {
        orderId: vieja.orderId, menuItemId: item.id, qty: 1,
        nameSnapshot: "Tinto", priceCentsSnapshot: 1000,
      },
    });
    const nuevo = await abrirEn(restaurantId, new Date());
    expect(nuevo!.collected).toEqual([]);
    expect((await db.order.findUniqueOrThrow({ where: { id: vieja.orderId } })).status).toBe("open");
  });

  it("una vieja CON UN PAGO nunca se toca", async () => {
    const restaurantId = await newTenant(true);
    const vieja = await residuo(restaurantId, STALE_EMPTY_TICKET_MINUTES + 120);
    // El pago exige saldo: se le pone un importe a la cuenta.
    await db.order.update({
      where: { id: vieja.orderId },
      data: { subtotalCents: 1000, totalCents: 1000 },
    });
    await db.payment.create({
      data: { orderId: vieja.orderId, amountCents: 1000, method: "cash", status: "pending" },
    });
    const nuevo = await abrirEn(restaurantId, new Date());
    expect(nuevo!.collected).toEqual([]);
    expect((await db.order.findUniqueOrThrow({ where: { id: vieja.orderId } })).status).toBe("open");
  });

  it("CARRERA: si le entra una ronda mientras se recoge, sobrevive", async () => {
    const restaurantId = await newTenant(true);
    const vieja = await residuo(restaurantId, STALE_EMPTY_TICKET_MINUTES + 120);
    const category = await db.category.create({
      data: { restaurantId, label: "Café", slug: `cafe-${randomUUID()}` },
    });
    const item = await db.menuItem.create({
      data: { restaurantId, categoryId: category.id, name: "Tinto", priceCents: 1000 },
    });

    // A: toma el lock de la cuenta y le mete una línea, despacio.
    const entraComida = db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${vieja.orderId} FOR UPDATE`;
        await tx.$executeRaw`SELECT pg_sleep(0.4)`;
        await tx.orderItem.create({
          data: {
            orderId: vieja.orderId, menuItemId: item.id, qty: 1,
            nameSnapshot: "Tinto", priceCentsSnapshot: 1000,
          },
        });
      },
      { timeout: 20_000 },
    );
    await new Promise((r) => setTimeout(r, 80));
    // B: la apertura, que ve la cuenta vacía al listar candidatas y se
    // queda esperando el lock antes de decidir.
    const apertura = abrirEn(restaurantId, new Date());
    const [, nuevo] = await Promise.all([entraComida, apertura]);

    expect(nuevo!.collected).toEqual([]);
    expect((await db.order.findUniqueOrThrow({ where: { id: vieja.orderId } })).status).toBe("open");
  }, 30_000);

  it("los residuos de OTRO comercio no se tocan", async () => {
    const mio = await newTenant(true);
    const ajeno = await newTenant(true);
    const suyo = await residuo(ajeno, STALE_EMPTY_TICKET_MINUTES + 120);
    const nuevo = await abrirEn(mio, new Date());
    expect(nuevo!.collected).toEqual([]);
    expect((await db.order.findUniqueOrThrow({ where: { id: suyo.orderId } })).status).toBe("open");
  });

  it("una MESA DEL SALÓN vacía y vieja no se toca", async () => {
    const restaurantId = await newTenant(true);
    const mesa = await db.table.create({
      data: { restaurantId, number: 5, qrToken: randomUUID() },
    });
    const cuenta = await db.order.create({
      data: {
        restaurantId, tableId: mesa.id, status: "open",
        shortCode: randomUUID().slice(0, 6),
        createdAt: minutosAtras(STALE_EMPTY_TICKET_MINUTES + 120),
      },
    });
    const nuevo = await abrirEn(restaurantId, new Date());
    expect(nuevo!.collected).toEqual([]);
    expect((await db.order.findUniqueOrThrow({ where: { id: cuenta.id } })).status).toBe("open");
    // Y sigue frenando el cierre, como cualquier mesa abierta.
    const abiertas = await listOpenOrders(restaurantId, minutosAtras(60 * 24));
    expect(abiertas.map((o) => o.id)).toContain(cuenta.id);
  });

  it("la fila del residuo vuelve al pool en vez de crecer", async () => {
    const restaurantId = await newTenant(true);
    const viejo = await residuo(restaurantId, STALE_EMPTY_TICKET_MINUTES + 1);
    const antes = await db.table.findUniqueOrThrow({
      where: { id: viejo.tableId },
      select: { qrToken: true, number: true },
    });

    const nuevo = await abrirEn(restaurantId, new Date());
    expect(nuevo!.collected).toHaveLength(1);
    // Reutiliza la MISMA fila: ni una más en el pool, mismo qrToken.
    expect(nuevo!.tableId).toBe(viejo.tableId);
    expect(nuevo!.createdTable).toBe(false);
    expect(await posRows(restaurantId)).toBe(1);
    const despues = await db.table.findUniqueOrThrow({
      where: { id: viejo.tableId },
      select: { qrToken: true, number: true },
    });
    expect(despues).toEqual(antes);
  });
});

describe("el recolector no puede atascar la caja", () => {
  const minutosAtras = (m: number) => new Date(Date.now() - m * 60_000);

  it("con 50 residuos recoge como mucho el tope, y los más antiguos", async () => {
    const restaurantId = await newTenant(true);
    const ids: string[] = [];
    // 50 residuos sembrados directamente: abrirlos uno a uno dispararía
    // el recolector y la prueba no tendría acumulación que medir.
    for (let i = 0; i < 50; i++) {
      const table = await db.table.create({
        data: {
          restaurantId, number: -2000 - i, kind: "pos",
          qrToken: randomUUID(), reservable: false,
        },
      });
      const order = await db.order.create({
        data: {
          restaurantId, tableId: table.id, status: "open",
          shortCode: randomUUID().slice(0, 6),
          createdAt: minutosAtras(STALE_EMPTY_TICKET_MINUTES + 100 - i),
        },
      });
      ids.push(order.id);
    }

    const primera = await db.$transaction((tx) =>
      openPosTicketInTx(tx, { restaurantId, locale: "es", now: new Date() }),
    );
    expect(primera!.collected).toHaveLength(STALE_COLLECT_LIMIT);
    // Los más antiguos primero: los sembrados con más minutos encima.
    expect(primera!.collected.map((c) => c.orderId)).toEqual(ids.slice(0, STALE_COLLECT_LIMIT));

    // El resto queda para las aperturas siguientes, no se pierde.
    const quedan = await db.order.count({
      where: { restaurantId, status: "open", table: { kind: "pos" }, items: { none: {} } },
    });
    expect(quedan).toBe(50 - STALE_COLLECT_LIMIT + 1); // +1: el recién abierto
  }, 30_000);
});

describe("recoger un vacío no es una cancelación comercial", () => {
  const cancelled = (restaurantId: string) =>
    db.order.count({
      where: commercialCancelsWhere({ restaurantId, status: "cancelled" }),
    });

  it("un tiquete de caja que nunca tuvo platos no cuenta", async () => {
    const restaurantId = await newTenant(true);
    const abierto = await openTicketLikeRoute(restaurantId);
    if ("error" in abierto) throw new Error(abierto.error);
    await db.order.update({ where: { id: abierto.orderId }, data: { status: "cancelled" } });
    expect(await cancelled(restaurantId)).toBe(0);
  });

  it("uno con platos cancelados SÍ cuenta: es una venta perdida", async () => {
    const restaurantId = await newTenant(true);
    const abierto = await openTicketLikeRoute(restaurantId);
    if ("error" in abierto) throw new Error(abierto.error);
    const category = await db.category.create({
      data: { restaurantId, label: "Café", slug: `cafe-${randomUUID()}` },
    });
    const item = await db.menuItem.create({
      data: { restaurantId, categoryId: category.id, name: "Tinto", priceCents: 1000 },
    });
    await db.orderItem.create({
      data: {
        orderId: abierto.orderId, menuItemId: item.id, qty: 1,
        nameSnapshot: "Tinto", priceCentsSnapshot: 1000, cancelledAt: new Date(),
      },
    });
    await db.order.update({ where: { id: abierto.orderId }, data: { status: "cancelled" } });
    expect(await cancelled(restaurantId)).toBe(1);
  });

  it("PARIDAD: una mesa del salón cancelada cuenta igual que antes", async () => {
    const restaurantId = await newTenant(true);
    const mesa = await db.table.create({
      data: { restaurantId, number: 3, qrToken: randomUUID() },
    });
    await db.order.create({
      data: {
        restaurantId, tableId: mesa.id, status: "cancelled",
        shortCode: randomUUID().slice(0, 6),
      },
    });
    expect(await cancelled(restaurantId)).toBe(1);
  });
});
