import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { PaymentMethod } from "@prisma/client";
import { db } from "@/lib/db";
import { GET } from "@/app/api/operator/tables/[id]/recent-payment/route";

/**
 * «Ver qué pagó» sólo entrega la cuenta que la tarjeta muestra: la última de
 * la mesa, pagada, cerrada por el comensal desde el celular y dentro de la
 * ventana de «recién pagada». Contra Postgres de verdad.
 */
const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["127.0.0.1", "localhost"].includes(url.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(url.pathname)) {
  throw new Error("Isolated local database required");
}

const session = vi.hoisted(() => ({ role: "operator", restaurantId: "" }));
vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: "u", role: session.role } }) }));
vi.mock("@/lib/activeRestaurant", () => ({ getActiveRestaurantId: async () => session.restaurantId }));
vi.mock("next-intl/server", () => ({ getTranslations: async () => (key: string) => key }));
// El envoltorio de seguridad necesita el entorno de Next; la ruta completa
// (con él) la recorre el e2e `e2e/phone-paid-detail.spec.ts`.
vi.mock("@/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));

const MIN = 60_000;
const slug = "phone-paid-" + randomUUID();
let co: string, mx: string, staff: string;

beforeAll(async () => {
  co = (await db.restaurant.create({ data: { slug, name: "Local", country: "CO" } })).id;
  mx = (await db.restaurant.create({ data: { slug: slug + "-mx", name: "Local MX", country: "MX" } })).id;
  staff = (await db.user.create({ data: { email: slug + "@example.test", passwordHash: "x", role: "mesero", restaurantId: co, name: "Carlos Mesero" } })).id;
});
beforeEach(() => {
  session.role = "operator";
  session.restaurantId = co;
});
afterAll(async () => {
  await db.restaurant.deleteMany({ where: { id: { in: [co, mx] } } });
  await db.user.deleteMany({ where: { id: staff } });
  await db.$disconnect();
});

type Pay = { method: PaymentMethod; amountCents: number; collectedByUserId?: string; minutesAgo: number; holder?: string; refundedCents?: number };

/** Mesa nueva con una cuenta pagada hace `minutesAgo` con esos pagos. */
async function paidTable(restaurantId: string, payments: Pay[], opts: { minutesAgo?: number; invoicePrefix?: string } = {}) {
  const table = await db.table.create({ data: { restaurantId, number: Math.floor(Math.random() * 1e6) + 10, qrToken: randomUUID() } });
  const paidAt = new Date(Date.now() - (opts.minutesAgo ?? 1) * MIN);
  const total = payments.reduce((s, p) => s + p.amountCents, 0);
  const order = await db.order.create({
    data: {
      restaurantId, tableId: table.id, shortCode: randomUUID(), status: "paid", paidAt,
      subtotalCents: total, totalCents: total,
      items: { create: [{ nameSnapshot: "Plato", qty: 1, priceCentsSnapshot: total }] },
    },
  });
  for (const p of payments) {
    const at = new Date(Date.now() - p.minutesAgo * MIN);
    const payment = await db.payment.create({
      data: {
        orderId: order.id, method: p.method, amountCents: p.amountCents, status: "approved",
        settledAt: at, createdAt: at, collectedByUserId: p.collectedByUserId, refundedCents: p.refundedCents ?? 0,
      },
    });
    if (p.holder !== undefined) {
      await db.kushkiTransaction.create({ data: { restaurantId, paymentId: payment.id, kushkiTxId: randomUUID(), kind: "charge", status: "approved", amountCents: p.amountCents, raw: {}, cardHolderName: p.holder, createdAt: at } });
      // Una devolución posterior, sin titular, no debe tapar el del cargo.
      if (p.refundedCents) {
        await db.kushkiTransaction.create({ data: { restaurantId, paymentId: payment.id, kushkiTxId: randomUUID(), kind: "refund", status: "approved", amountCents: p.refundedCents, raw: {}, cardHolderName: null } });
      }
    }
  }
  if (opts.invoicePrefix !== undefined) {
    await db.simpleInvoice.create({ data: { orderId: order.id, restaurantId, invoiceNumber: 7, totalCents: total, snapshot: { invoicePrefix: opts.invoicePrefix } } });
  }
  return { table, order };
}

const get = (tableId: string, orderId: string) =>
  GET(new Request(`http://localhost/api/operator/tables/${tableId}/recent-payment?orderId=${orderId}`, { headers: { "x-real-ip": randomUUID() } }), {
    params: Promise.resolve({ id: tableId }),
  });

it("entrega la cuenta recién pagada desde el celular, sin caché y sólo con lo que se pinta", async () => {
  const { table, order } = await paidTable(co, [{ method: "kushki_card", amountCents: 50_000, minutesAgo: 1, holder: "ANA RUIZ" }]);
  const res = await get(table.id, order.id);
  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  const body = await res.json();
  expect(body).not.toHaveProperty("orderId");
  expect(body.currency).toBe("COP");
  expect(body.payments[0].who).toEqual({ kind: "payer", name: "ANA RUIZ" });
  session.role = "terminal";
  const asTerminal = await (await get(table.id, order.id)).json();
  expect(asTerminal.payments[0].who).toBeNull();
});

it("404 para una cuenta pagada fuera de la ventana de «recién pagada»", async () => {
  const { table, order } = await paidTable(co, [{ method: "kushki_card", amountCents: 50_000, minutesAgo: 20 }], { minutesAgo: 20 });
  for (const role of ["operator", "mesero", "terminal"]) {
    session.role = role;
    const res = await get(table.id, order.id);
    expect(res.status).toBe(404);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  }
});

it("404 para una cuenta cerrada por el equipo (efectivo o datáfono)", async () => {
  const cash = await paidTable(co, [{ method: "cash", amountCents: 50_000, minutesAgo: 1, collectedByUserId: staff }]);
  expect((await get(cash.table.id, cash.order.id)).status).toBe(404);
  // Pagó una parte desde el celular, pero cerró el mesero: tampoco.
  const mixed = await paidTable(co, [
    { method: "kushki_card", amountCents: 20_000, minutesAgo: 3 },
    { method: "cash", amountCents: 30_000, minutesAgo: 1, collectedByUserId: staff },
  ]);
  expect((await get(mixed.table.id, mixed.order.id)).status).toBe(404);
});

it("404 desde otra mesa y si después se abrió otra cuenta; 403 desde otro comercio", async () => {
  const a = await paidTable(co, [{ method: "kushki_card", amountCents: 10_000, minutesAgo: 1 }]);
  const b = await paidTable(co, [{ method: "kushki_card", amountCents: 10_000, minutesAgo: 1 }]);
  expect((await get(b.table.id, a.order.id)).status).toBe(404);
  session.restaurantId = mx;
  expect((await get(a.table.id, a.order.id)).status).toBe(403);
  session.restaurantId = co;
  await db.order.create({ data: { restaurantId: co, tableId: a.table.id, shortCode: randomUUID(), status: "placed" } });
  expect((await get(a.table.id, a.order.id)).status).toBe(404);
});

it("cuenta dividida: «Cobró» el mesero, «Pagó» el titular del cargo pese a la devolución, moneda y factura congeladas", async () => {
  await db.restaurant.update({ where: { id: mx }, data: { invoicePrefix: "NUEVO" } });
  session.restaurantId = mx;
  const staffMx = await db.user.create({ data: { email: "mx-" + slug + "@example.test", passwordHash: "x", role: "mesero", restaurantId: mx, name: "Lupita" } });
  const { table, order } = await paidTable(
    mx,
    [
      { method: "cash", amountCents: 30_000, minutesAgo: 4, collectedByUserId: staffMx.id },
      { method: "kushki_card", amountCents: 20_000, minutesAgo: 1, holder: "Ana", refundedCents: 5_000 },
    ],
    { invoicePrefix: "FE" },
  );
  const body = await (await get(table.id, order.id)).json();
  expect(body.currency).toBe("MXN");
  expect(body.invoiceNumber).toBe("FE7");
  expect(body.payments.map((p: { who: unknown; refundedCents: number }) => [p.who, p.refundedCents])).toEqual([
    [{ kind: "collector", name: "Lupita" }, 0],
    [{ kind: "payer", name: "Ana" }, 5_000],
  ]);
});
