import { createHmac, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { once } from "node:events";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createBackup } from "@/lib/backups/service";
import { restoreSnapshot } from "@/lib/backups/restore";
import { db } from "@/lib/db";
import { decrypt } from "@/lib/crypto";
import { POST as requestInvoice } from "@/app/api/tenant/[slug]/orders/[orderId]/invoice-request/route";
import { POST as lookupCustomer } from "@/app/api/tenant/[slug]/orders/[orderId]/invoice-customer/route";
import { POST as moveOrder } from "@/app/api/operator/orders/[id]/move/route";
import { removeOrderDiscount } from "@/lib/dinerDiscount";
import { PATCH as patchItem } from "@/app/api/operator/order-items/[id]/route";
import { PATCH as patchRound } from "@/app/api/operator/rounds/[id]/route";
import { PATCH as patchOrder } from "@/app/api/operator/orders/[id]/route";
import { act } from "@/lib/rappi/orders";
import { pollStore, receive } from "@/lib/rappi/receive";
import { RappiError } from "@/lib/rappi/contract";
import { httpClient, type RappiClient } from "@/lib/rappi/client";
import { POST as webhook } from "@/app/api/webhooks/rappi/route";
import { PUT as configure, GET as listStores } from "@/app/api/admin/restaurants/[id]/rappi/route";
import { PUT as map, DELETE as forget } from "@/app/api/operator/rappi/mappings/route";
import { GET as inbox } from "@/app/api/operator/rappi/orders/route";
import { GET as cancellations } from "@/app/api/operator/rappi/cancellations/route";
import { GET as handoff, POST as decide } from "@/app/api/operator/rappi/orders/[id]/route";
import { issueInvoiceOnPaid } from "@/lib/invoiceOnPaid";
import { computeOpenShiftMetrics } from "@/lib/shift";
import { computeTaxSummary, loadSalesPostingOrders } from "@/lib/erp/accountingData";
import { loadDashboardSales } from "@/lib/reports/dashboardSalesQuery";
import { loadChannels, loadProducts, loadTotals, loadMethods } from "@/lib/salesAnalysis/queries";
import { consumeOrderStock } from "@/lib/erp/consumption";
import sandbox from "./fixtures/rappi/anexo-pedido-sandbox-dev.json";
import reference from "./fixtures/rappi/anexo-pedido-get-orders.json";

const queued = vi.hoisted(() => [] as (() => Promise<void>)[]);
vi.mock("next/server", async importOriginal => ({
  ...await importOriginal<typeof import("next/server")>(), after: (task: () => Promise<void>) => queued.push(task),
}));
const session = vi.hoisted(() => {
  process.env.MESAPAY_SECRET_KEY = "a1".repeat(32);
  process.env.RAPPI_MODE = "mock";
  return { restaurantId: "", role: "operator", id: "fake" };
});
vi.mock("@/auth", () => ({ auth: async () => ({ user: session }) }));
vi.mock("@/lib/activeRestaurant", () => ({
  getActiveRestaurantId: async () => session.restaurantId,
  getActiveContext: async () => ({ restaurantId: session.restaurantId, session: { user: session } }),
}));
vi.mock("next-intl/server", async () => {
  const { strictT } = await import("@/test/strictIntl");
  return { getLocale: async () => "es", getTranslations: async (args: { namespace: string }) => strictT(args.namespace) };
});

const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!(url.host === "127.0.0.1:5545" && /^\/mesapay_rappi_(validation|test)$/.test(url.pathname)) &&
    !(process.env.CI && url.host === "127.0.0.1:5432" && url.pathname === "/mesapay_ci_test"))
  throw new Error("Requires mesapay_rappi_validation or mesapay_rappi_test on 127.0.0.1:5545");

const secret = randomUUID();
let storeId = "";
let restaurantId = "";
let menuItemId = "";
let other = "";
const modules = ["rappi", "inventory", "recipes", "accounting", "einvoicing"];
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const req = (path: string, body?: unknown, method = "GET") => new Request("http://localhost/api/" + path, {
  method, body: JSON.stringify(body), headers: { "content-type": "application/json" },
});
const api = "operator/rappi/";
function signature(raw: string, t = Math.floor(Date.now() / 1000)) {
  return "t=" + t + ",sign=" + createHmac("sha256", secret).update(t + "." + raw).digest("hex");
}
function send(raw: string, sig = signature(raw)) {
  return webhook(new Request("http://localhost/api/webhooks/rappi", {
    method: "POST", body: raw, headers: sig ? { "Rappi-Signature": sig } : {},
  }));
}
function sample(id: string) {
  return { ...sandbox, order_detail: { ...sandbox.order_detail, order_id: id }, store: { ...sandbox.store, internal_id: storeId } };
}
const load = (externalId: string) => db.rappiOrder.findFirstOrThrow({ where: { externalId, store: { storeId } } });
async function pending(id: string) {
  expect((await send(JSON.stringify(sample(id)))).status).toBe(200);
  return load(id);
}
const cancel = (order_id: string) => send(JSON.stringify({ event: "canceled_with_charge", store_id: storeId, order_id }));
const accept = { action: "accept", minutes: 12 } as const;
const reject = { action: "reject", rejection: { reason: "STORE_CLOSED", additional_info: {} } } as const;
const client = (): RappiClient => ({ take: vi.fn(async () => {}), reject: vi.fn(async () => {}),
  ready: vi.fn(async () => {}), handoff: vi.fn(async () => "0375"), events: vi.fn(async () => []), orders: vi.fn(async () => []) });
const setup = (settings: object) => configure(req("admin/restaurants/" + restaurantId + "/rappi", { storeId, ...settings }, "PUT"), ctx(restaurantId));
const update = (data: object) => db.rappiStore.update({ where: { storeId }, data });
const decision = (id: string, body: unknown) => decide(req(api + "orders/" + id, body, "POST"), ctx(id));

beforeAll(async () => {
  const tenant = await db.restaurant.create({ data: {
    name: "Mock", slug: randomUUID(), country: "CO", enabledModules: modules, hasBar: true,
    kitchenAutoFire: true, kitchenPrintEnabled: true, barAutoFire: true, barPrintEnabled: true,
  } });
  restaurantId = session.restaurantId = tenant.id;
  other = (await db.restaurant.create({ data: { name: "Other", slug: randomUUID(), enabledModules: modules } })).id;
  storeId = String(Date.now());
  await db.printer.createMany({ data: (["kitchen", "bar"] as const).map(station => ({
    restaurantId, label: station, station, host: "127.0.0.1",
  })) });
  const cat = await db.category.create({ data: { restaurantId, label: "Bar", slug: "bar", prepStation: "bar" } });
  menuItemId = (await db.menuItem.create({ data: {
    restaurantId, categoryId: cat.id, name: "Ensalada", priceCents: 999,
    modifiers: [{ id: "extra", label: "Extra", type: "checkbox", opts: ["Queso"] }],
  } })).id;
  const ingredient = await db.ingredient.create({ data: { restaurantId, name: "Queso", measureKind: "mass" } });
  await db.recipe.create({ data: { restaurantId, menuItemId,
    items: { create: { ingredientId: ingredient.id, qtyBase: 10 } },
    modifierItems: { create: { ingredientId: ingredient.id, modifierId: "extra", optLabel: "Queso", qtyBase: 2 } },
  } });
  session.role = "platform_admin";
  expect((await setup({ webhookSecret: secret })).status).toBe(200);
  session.role = "operator";
});

afterAll(async () => {
  if (!restaurantId) return;
  await db.rappiOrder.deleteMany({ where: { store: { restaurantId } } });
  await db.recipe.deleteMany({ where: { restaurantId } });
  await db.order.deleteMany({ where: { restaurantId } });
  await db.restaurant.deleteMany({ where: { id: { in: [restaurantId, other] } } });
});

describe("Rappi en PostgreSQL", () => {
  it("sólo plataforma puede ajustar tiendas, sin entregar ni el secreto ni el cifrado", async () => {
    expect((await setup({ autoAccept: true })).status).toBe(403);
    session.role = "platform_admin";
    const response = await listStores(req("admin/restaurants/" + restaurantId + "/rappi"), ctx(restaurantId));
    const text = await response.text();
    expect(text).not.toContain(secret);
    expect(text).not.toContain("webhookSecret");
    expect(JSON.parse(text).stores[0]).toMatchObject({ autoAccept: false, consumeStock: false, pollEnabled: false, deadlineMinutes: 4 });
    expect((await configure(req("admin/restaurants/" + other + "/rappi", { storeId, webhookSecret: "bad" }, "PUT"), ctx(other))).status).toBe(409);
    session.role = "operator";
    expect(decrypt((await update({})).webhookSecretEnc!)).toBe(secret);
  });

  it("rechaza firma ausente, incorrecta, cuerpo alterado, firma vieja, tienda desconocida y exceso de bytes", async () => {
    const raw = JSON.stringify(sample("1"));
    for (const sig of ["", "t=123,sign=00", signature(raw + " "), signature(raw, Math.floor(Date.now()/1000) - 301)]) {
      const res = await send(raw, sig);
      expect(res.status).toBe(401);
      expect(await res.text()).toBe("");
    }
    expect((await send("x".repeat(524289))).status).toBe(413);
    expect((await send(JSON.stringify({ ...sample("1"), store: { internal_id: "0" } }))).status).toBe(401);
    expect(await db.rappiEvent.count({ where: { store: { restaurantId } } })).toBe(0);
  });

  it("PING exige tienda activa y firma, no acepta con el módulo apagado", async () => {
    const ping = JSON.stringify({ store_id: Number(storeId) });
    expect(await (await send(ping)).json()).toEqual({ status: "OK", description: "Store on" });
    await db.restaurant.update({ where: { id: restaurantId }, data: { enabledModules: [] } });
    expect((await send(ping)).status).toBe(401);
    expect((await send(JSON.stringify(sample("1")))).status).toBe(401);
    expect((await inbox(req(api + "orders"))).status).toBe(404);
    expect(await db.rappiOrder.count({ where: { store: { restaurantId } } })).toBe(0);
    await db.restaurant.update({ where: { id: restaurantId }, data: { enabledModules: modules } });
  });

  it("dos solicitudes simultáneas y una repetida conservan tres eventos cifrados y un único pendiente", async () => {
    const raw = JSON.stringify(sample("2"), null, 2);
    const results = await Promise.all([send(raw), send(raw)]);
    expect(results.map(r => r.status)).toEqual([200, 200]);
    const row = await pending("2");
    expect(row.state).toBe("pending");
    expect(row.deadlineAt!.getTime() - row.createdAt.getTime()).toBeGreaterThan(230000);
    const events = await db.rappiEvent.findMany({ where: { store: { restaurantId }, externalId: "2" } });
    expect(events.map(e => e.result).sort()).toEqual(["duplicate", "duplicate", "pending"]);
    expect(events.filter(e => decrypt(e.rawEnc!) === raw)).toHaveLength(2);
    expect(await db.rappiOrder.count({ where: { store: { restaurantId } } })).toBe(1);
    expect(await db.order.count({ where: { restaurantId } })).toBe(0);
    const body = await (await inbox(req(api + "orders"))).text();
    expect(body).not.toContain("juan@example.com");
    expect(body).not.toContain("billing_information");
    await expect(act(other, row.id, accept, client())).rejects.toMatchObject({ status: 404 });
    session.role = "mesero";
    expect((await decision(row.id, accept)).status).toBe(403);
    session.role = "operator";
    expect((await cancel("2")).status).toBe(200);
    expect((await decision(row.id, accept)).status).toBe(409);
  });

  it("cancelación previa a NEW_ORDER y repetida no resucita el pedido", async () => {
    await cancel("3");
    await cancel("3");
    expect(await pending("3")).toMatchObject({ state: "cancelled", orderId: null });
  });

  it("programado en cero no inicia la cocina y se libera con el NEW_ORDER definitivo", async () => {
    const data = structuredClone(sample("4"));
    data.order_detail.totals.total_order = 0;
    data.order_detail.items[0].price = 0;
    await send(JSON.stringify({ ...data, action: "scheduled" }));
    const initial = await load("4");
    expect(initial).toMatchObject({ state: "scheduled", deadlineAt: null });
    expect((await decision(initial.id, accept)).status).toBe(409);
    expect(await pending("4")).toMatchObject({ id: initial.id, state: "pending", totals: { total_order: 10000 } });
    await send(JSON.stringify({ action: "cancelled", order_detail: { order_id: "5", store_id: storeId } }));
    expect((await pending("5")).state).toBe("cancelled");
  });

  it("con dos operadores sólo se ejecuta una acción para aceptar/aceptar y aceptar/rechazar", async () => {
    for (const second of [accept, reject]) {
      const fake = client();
      const row = await pending(second.action === "accept" ? "6" : "7");
      const results = await Promise.allSettled([act(restaurantId, row.id, accept, fake), act(restaurantId, row.id, second, fake)]);
      expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
      expect(vi.mocked(fake.take).mock.calls.length + vi.mocked(fake.reject).mock.calls.length).toBe(1);
      const actual = await load(row.externalId);
      expect(actual.state).toBe(vi.mocked(fake.take).mock.calls.length ? "accepted" : "rejected");
      if (actual.orderId) {
        expect(await db.round.count({ where: { orderId: actual.orderId } })).toBe(1);
        expect(await db.payment.count({ where: { orderId: actual.orderId } })).toBe(1);
      }
      await cancel(row.externalId);
    }
  });

  it("conserva evidencia de rechazo, timeout y vencimiento, sin cocina", async () => {
    const fake = client();
    const row = await pending("8");
    vi.mocked(fake.take).mockRejectedValueOnce(new RappiError("rappi_refused", 502)).mockRejectedValueOnce(new Error("timeout"));
    await expect(act(restaurantId, row.id, accept, fake)).rejects.toMatchObject({ code: "rappi_refused" });
    expect(await load("8")).toMatchObject({ state: "pending", orderId: null });
    await expect(act(restaurantId, row.id, accept, fake)).rejects.toMatchObject({ code: "rappi_uncertain" });
    expect(await load("8")).toMatchObject({ state: "taking", lastError: "rappi_uncertain", orderId: null });
    await expect(act(restaurantId, row.id, reject, fake)).rejects.toMatchObject({ code: "conflict" });
    await db.rappiOrder.update({ where: { id: row.id }, data: { attemptedAt: new Date(0) } });
    expect((await act(restaurantId, row.id, accept, fake)).state).toBe("accepted");
    await cancel("8");
    const late = await pending("9");
    await db.rappiOrder.update({ where: { id: late.id }, data: { deadlineAt: new Date(0) } });
    expect((await decision(late.id, accept)).status).toBe(409);
    expect(await load("9")).toMatchObject({ state: "expired", orderId: null });
  });

  it("limita las notificaciones ambiguas y permite rechazar sólo con un motivo válido", async () => {
    const row = await pending("16");
    const fake = client();
    await act(restaurantId, row.id, accept, fake);
    vi.mocked(fake.ready).mockRejectedValue(new Error("timeout"));
    for (let i = 0; i < 3; i++) await expect(act(restaurantId, row.id, { action: "ready" }, fake))
      .rejects.toMatchObject({ code: "rappi_uncertain" });
    await expect(act(restaurantId, row.id, { action: "ready" }, fake)).rejects.toMatchObject({ code: "ready_limit" });
    expect(fake.ready).toHaveBeenCalledTimes(3);
    await cancel("16");
    const other = await pending("17");
    expect((await decision(other.id, { action: "reject", rejection: { reason: "BAD" } })).status).toBe(400);
    expect((await decision(other.id, reject)).status).toBe(200);
    expect(await load("17")).toMatchObject({ state: "rejected", rejection: "STORE_CLOSED", orderId: null });
  });

  it("cancelación durante el take gana a una respuesta tardía", async () => {
    const row = await pending("10");
    await expect(act(restaurantId, row.id, accept, { ...client(), take: async () => { await cancel("10"); } }))
      .rejects.toMatchObject({ code: "conflict" });
    expect(await load("10")).toMatchObject({ state: "cancelled", orderId: null });
  });

  it("si la inserción local falla tras take, sync sólo repite la transacción local", async () => {
    const row = await pending("11");
    const fake = client();
    await db.rappiOrder.update({ where: { id: row.id }, data: { items: [{ price: -1 }] } });
    await expect(act(restaurantId, row.id, accept, fake)).rejects.toMatchObject({ code: "sync_required" });
    expect(await load("11")).toMatchObject({ state: "taken", orderId: null });
    await db.rappiOrder.update({ where: { id: row.id }, data: { items: row.items! } });
    expect((await act(restaurantId, row.id, { action: "sync" }, fake)).state).toBe("accepted");
    expect(fake.take).toHaveBeenCalledTimes(1);
    await cancel("11");
  });

  it("equivalencias, barra, cocina, impresión, efectivo marcado y aislamiento fiscal", async () => {
    const put = (body: object) => map(req(api + "mappings", { menuItemId, ...body }, "PUT"));
    const product = await put({ kind: "product", by: "id", value: "2089918083" });
    expect(product.status).toBe(200);
    expect((await put({ kind: "topping", by: "sku", value: "11", modifierId: "extra", optionLabel: "Queso" })).status).toBe(200);
    expect((await put({ kind: "topping", by: "sku", value: "12", modifierId: "extra", optionLabel: "X" })).status).toBe(400);
    const ref = structuredClone(reference[0]);
    ref.order_detail.items[0].subitems[0].quantity = 2;
    const order = { ...ref, store: { ...ref.store, internal_id: storeId }, order_detail: {
      ...ref.order_detail, order_id: "12", delivery_method: "marketplace", payment_method: "cash",
      totals: { ...ref.order_detail.totals, total_order: 204180.37 },
    } };
    const raw = JSON.stringify(order);
    await send(raw);
    const row = await load("12");
    expect(row).toMatchObject({ restaurantCash: true, discounts: ref.order_detail.discounts, totals: order.order_detail.totals });
    const displayed = await listed(row.id);
    expect(displayed.firstName).toBe("John");
    expect(displayed.firstNameEnc).toBeUndefined();
    expect(displayed.defaultMinutes).toBe(15);
    expect((await decide(new Request("http://localhost/api/operator/rappi/orders/" + row.id, {
      method: "POST", headers: { "X-Rappi-Version": "stale" }, body: JSON.stringify(accept),
    }), ctx(row.id))).status).toBe(409);
    expect((await decision(row.id, { action: "accept", minutes: 21 })).status).toBe(400);
    expect((await decision(row.id, accept)).status).toBe(200);
    expect(await (await handoff(req(api + "orders/" + row.id), ctx(row.id))).json()).toEqual({ code: "0375" });
    expect((await load("12")).actedBy).toBe("fake");
    const orderId = (await load("12")).orderId!;
    const local = await db.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true, payments: true } });
    expect(local).toMatchObject({ status: "paid", isRappi: true, totalCents: 20418037, payments: [{ method: "rappi", amountCents: 20418037 }] });
    expect(local.items.find(i => i.station === "bar")).toMatchObject({ menuItemId, priceCentsSnapshot: 5590000, modifierSelections: { extra: ["Queso", "Queso"] } });
    expect(local.items.find(i => i.station === "kitchen")).toMatchObject({ menuItemId: null, notes: expect.stringContaining("Sin mapear") });
    expect(await db.printJob.count({ where: { restaurantId, orderId } })).toBe(2);
    expect(await issueInvoiceOnPaid({ tenantId: restaurantId, orderId, emit: "none" })).toEqual({ status: "skipped", reason: "not_billable" });
    expect((await consumeOrderStock(orderId)).status).toBe("already");
    expect(await db.stockMovement.count({ where: { orderId } })).toBe(0);
    const range = { from: new Date(Date.now() - 3600000), to: new Date(Date.now() + 3600000) };
    expect(await loadSalesPostingOrders(restaurantId, range)).toEqual([]);
    expect((await computeTaxSummary(restaurantId, range)).sales.grossCents).toBe(0);
    expect(await computeOpenShiftMetrics(restaurantId, { openedAt: range.from })).toMatchObject({ payments: 0, grossCents: 0, cashCents: 0 });
    const tax = { kind: "inc", pct: 8 } as const;
    expect(await loadDashboardSales(restaurantId, range, tax)).toEqual([]);
    expect(await loadChannels(db, { restaurantId, start: range.from, end: range.to, cutoffHour: 0, tax, axis: "pago", dims: { canal: "rappi" } }))
      .toMatchObject([{ channel: "rappi", netCents: Math.round(16770000/1.08) + Math.round(7680000/1.08) - 10000, orders: 1 }]);
    expect((await decision(row.id, { action: "ready" })).status).toBe(200);
    const repeat = await decision(row.id, { action: "ready" });
    expect(repeat.status).toBe(409);
    expect(await repeat.json()).toEqual({ error: "conflict" });
    await cancel("12");
    await cancel("12");
    const notices = await db.printJob.findMany({ where: { orderId, dedupeKey: { startsWith: "rappi_cancel:" } } });
    expect(notices).toHaveLength(2);
    for (const notice of notices) expect(notice.payload).toMatchObject({ ticket: {
      destinationLine: expect.stringContaining("12"), stationLine: expect.stringMatching(/CANCEL/i),
      noticeLine: expect.any(String),
    } });
    expect(await db.round.findFirst({ where: { orderId } })).toMatchObject({ status: "cancelled" });
    expect(await db.orderItem.count({ where: { orderId, cancelledAt: null } })).toBe(0);
    session.role = "kitchen";
    expect((await (await cancellations(req(api + "cancellations"))).json()).cancellations[0].orderId).toBe(orderId);
    session.role = "operator";
    await update({ consumeStock: true, autoAccept: true });
    order.order_detail.order_id = "13";
    await send(JSON.stringify(order));
    expect((await load("13")).state).toBe("pending");
    expect(queued).toHaveLength(1);
    await queued.shift()!();
    const auto = await load("13");
    expect(auto.state).toBe("accepted");
    expect(await db.stockMovement.findMany({ where: { orderId: auto.orderId } })).toMatchObject([{ qtyBase: -42 }]);
    await update({ autoAccept: false, consumeStock: false });
    const mapping = await product.json();
    expect((await forget(req(api + "mappings?id=" + mapping.id, undefined, "DELETE"))).status).toBe(200);
  });

  it("con Rappi apagado, salón y recogida conservan caja, inventario, libro, resumen y factura local", async () => {
    await db.restaurant.update({ where: { id: restaurantId }, data: { enabledModules: modules.filter(m => m !== "rappi") } });
    const range = { from: new Date(Date.now() - 3600000), to: new Date(Date.now() + 3600000) };
    try {
      for (const orderType of ["dineIn", "pickup"] as const) {
        const number = orderType === "dineIn" ? 7 : -1;
        const table = await db.table.upsert({
          where: { restaurantId_number: { restaurantId, number } },
          create: { restaurantId, number, kind: number === -1 ? "pickup" : "standard", qrToken: randomUUID() }, update: {},
        });
        const order = await db.order.create({ data: {
          restaurantId, tableId: table.id, shortCode: randomUUID(), orderType, paidAt: new Date(),
          status: "paid", totalCents: 10000, subtotalCents: 10000,
          items: { create: { menuItemId, qty: 1, priceCentsSnapshot: 10000, nameSnapshot: "Item" } },
          payments: { create: { status: "approved", amountCents: 10000, method: number === -1 ? "demo_card" : "cash" } },
        } });
        expect(order.isRappi).toBe(false);
        expect(await consumeOrderStock(order.id)).toMatchObject({ status: "consumed", movements: 1 });
        expect((await issueInvoiceOnPaid({ tenantId: restaurantId, orderId: order.id, emit: "none", deliverEmail: false })).status).toBe("issued");
      }
      expect(await db.simpleInvoice.count({ where: { restaurantId } })).toBe(2);
      expect(await loadSalesPostingOrders(restaurantId, range)).toHaveLength(2);
      expect((await computeTaxSummary(restaurantId, range)).sales.grossCents).toBe(20000);
      expect(await computeOpenShiftMetrics(restaurantId, { openedAt: range.from })).toMatchObject({ payments: 2, grossCents: 20000, cashCents: 10000 });
      expect(await loadDashboardSales(restaurantId, range, { kind: "none", pct: 0 })).toHaveLength(2);
    } finally {
      await db.restaurant.update({ where: { id: restaurantId }, data: { enabledModules: modules } });
    }
  });

  it("el simulador envía ambos anexos y variantes al receptor local", async () => {
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const result = await send(Buffer.concat(chunks).toString(), String(request.headers["rappi-signature"]));
      response.writeHead(result.status).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no port");
      const simulate = (variant: string, id: string) => promisify(execFile)(process.execPath,
        ["scripts/rappi-simulate.mjs", variant, storeId, id], {
          env: { NODE_ENV: "test", RAPPI_SIM_PORT: String(address.port), RAPPI_SIM_SECRET: secret },
        });
      await simulate("ping", "21");
      await simulate("scheduled", "21");
      await simulate("unschedule", "21");
      await simulate("reference", "22");
      await simulate("cancel", "22");
      await simulate("sandbox", "23");
      await simulate("cash", "24");
      await simulate("unreadable", "25");
      expect((await load("25")).state).toBe("unreadable");
      expect((await load("21")).state).toBe("cancelled");
      expect((await load("22")).state).toBe("cancelled");
      expect((await load("23")).state).toBe("pending");
      expect((await load("24")).restaurantCash).toBe(true);
    } finally { server.close(); }
  });

  it("no consulta por defecto, limita el GET por tienda, no procesa otra y no duplica el webhook", async () => {
    const fake = client();
    await expect(pollStore(storeId, fake)).rejects.toMatchObject({ code: "poll_disabled" });
    await update({ pollEnabled: true });
    const raw = JSON.stringify(sample("14"));
    await receive(Buffer.from(raw), signature(raw), fake);
    vi.mocked(fake.orders).mockResolvedValue([sample("14"), sample("15"), sandbox]);
    const result = await Promise.allSettled([pollStore(storeId, fake), pollStore(storeId, fake)]);
    expect(result.find(r => r.status === "fulfilled")).toMatchObject({ value: { received: 3, failed: 1 } });
    expect(fake.orders).toHaveBeenCalledTimes(1);
    expect(await load("15")).toMatchObject({ state: "pending" });
    expect(await db.rappiOrder.count({ where: { store: { restaurantId }, externalId: "14" } })).toBe(1);
  });
});

async function listed(id: string) {
  const result = await (await inbox(req(api + "orders"))).json();
  return result.orders.find((o: { id: string }) => o.id === id);
}

it("I-1 timeout y transición inválida tras reintentar, eventos positivos concilian una sola vez", async () => {
  const row = await pending("101");
  const fake = client();
  vi.mocked(fake.take).mockRejectedValueOnce(new Error()).mockRejectedValueOnce(new RappiError("rappi_refused", 502));
  await expect(act(restaurantId, row.id, accept, fake)).rejects.toThrow("rappi_uncertain");
  await db.rappiOrder.update({ where: { id: row.id }, data: { attemptedAt: new Date(0) } });
  await expect(act(restaurantId, row.id, accept, fake)).rejects.toThrow("rappi_refused");
  const review = await listed(row.id);
  expect(review).toMatchObject({ state: "take_review", orderId: null });
  const check = { action: "check", attempt: review.attempt } as const;
  await expect(act(restaurantId, row.id, check, fake)).rejects.toThrow("inconclusive");
  vi.mocked(fake.events).mockResolvedValue(["taken_visible_order"]);
  const done = await act(restaurantId, row.id, check, fake);
  expect(done.state).toBe("accepted");
  expect(done.orderId).toBeTruthy();
  expect(fake.take).toHaveBeenCalledTimes(2);
  await expect(act(restaurantId, row.id, check, fake)).rejects.toThrow("conflict");
  await cancel("101");
});

it("I-1 expiran concesiones interrumpidas y decisiones inciertas con trazabilidad, sin repetir HTTP", async () => {
  for (const [num, state, expected] of [
    ["102", "taking", "take_review"], ["103", "rejecting", "reject_review"], ["104", "notifying", "ready_review"],
  ] as const) {
    const row = await pending(num);
    if (state === "notifying") await act(restaurantId, row.id, accept, client());
    const attempt = randomUUID();
    await db.rappiOrder.update({ where: { id: row.id }, data: {
      state, attempt, attemptedAt: new Date(0), deadlineAt: new Date(0), readyAttempts: 3,
    } });
    expect(await listed(row.id)).toMatchObject({ state: expected, attempt });
    const resolve = { action: "resolve", attempt, confirmed: state !== "rejecting" };
    expect((await decision(row.id, { ...resolve, attempt: randomUUID() })).status).toBe(409);
    expect((await decision(row.id, resolve)).status).toBe(200);
    expect((await decision(row.id, resolve)).status).toBe(409);
    expect((await load(num)).state).toBe(state === "taking" ? "accepted" : state === "rejecting" ? "expired" : "ready");
    expect(await db.auditEvent.findFirst({ where: { targetId: row.id, kind: "rappi.resolve" } }))
      .toMatchObject({ actorUserId: "fake", restaurantId, diff: { before: { state, attempt }, after: { confirmed: resolve.confirmed } } });
    await cancel(num);
  }
});

it("I-2 llaves de tienda por evento, independientes del secreto general", async () => {
  const key = randomUUID();
  session.role = "platform_admin";
  const result = await setup({ eventSecrets: { PING: key } });
  session.role = "operator";
  expect(result.status).toBe(200);
  expect(await result.text()).not.toContain(key);
  const ping = JSON.stringify({ store_id: storeId });
  expect((await send(ping, signedWith(ping, key))).status).toBe(200);
  expect((await send(ping)).status).toBe(200);
  const raw = JSON.stringify(sample("105"));
  expect((await send(raw, signedWith(raw, key))).status).toBe(401);
});

function signedWith(raw: string, key: string) {
  const t = Math.floor(Date.now()/1000);
  return "t=" + t + ",sign=" + createHmac("sha256", key).update(t + "." + raw).digest("hex");
}

it("I-4 un subítem inválido se ve, conserva el crudo y sólo admite rechazo", async () => {
  const data = sample("106");
  const raw = JSON.stringify({ ...data, order_detail: { ...data.order_detail, items: [
    { ...data.order_detail.items[0], name: "Sopa", subitems: [{ quantity: 0 }] },
  ] } });
  await update({ autoAccept: true });
  try {
    expect((await send(raw)).status).toBe(200);
    const row = await load("106");
    expect(await listed(row.id)).toMatchObject({ state: "unreadable", partialItems: [expect.stringContaining("Sopa")],
      items: [], totals: { total_order: 10000 } });
    const event = await db.rappiEvent.findFirstOrThrow({ where: { externalId: "106", store: { restaurantId } } });
    expect(decrypt(event.rawEnc!)).toBe(raw);
    expect((await decision(row.id, accept)).status).toBe(409);
    expect((await decision(row.id, reject)).status).toBe(200);
    expect((await load("106")).state).toBe("rejected");
  } finally { await update({ autoAccept: false }); }
});

it("m1 y m3 JSON inválido siempre da 401 y PING no acumula originales", async () => {
  const before = await db.rappiEvent.count({ where: { store: { restaurantId } } });
  for (let i = 0; i < 5; i++) expect((await send(JSON.stringify({ store_id: storeId }))).status).toBe(200);
  expect.soft(await db.rappiEvent.count({ where: { store: { restaurantId } } })).toBe(before);
  expect((await send("{", "")).status).toBe(401);
});

it("I-3 restaurar no rebobina tienda, pedidos, impresión, eventos ni claves", async () => {
  const row = await pending("107");
  const sku = sample("107").order_detail.items[0];
  await db.rappiMapping.create({ data: { restaurantId, kind: "product", by: "name", value: sku.name, menuItemId } });
  await update({ consumeStock: true });
  const backup = await createBackup({ restaurantId, kind: "manual" });
  const rotated = randomUUID();
  session.role = "platform_admin";
  await setup({ webhookSecret: rotated });
  session.role = "operator";
  try {
    const { orderId } = await act(restaurantId, row.id, accept, client());
    const movement = await db.stockMovement.findFirstOrThrow({ where: { orderId } });
    const level = await db.stockLevel.findUniqueOrThrow({ where: { ingredientId: movement.ingredientId } });
    const acceptedBackup = await createBackup({ restaurantId, kind: "manual" });
    const after = JSON.stringify(sample("108"));
    expect((await send(after, signedWith(after, rotated))).status).toBe(200);
    await restoreSnapshot({ restaurantId, backupId: backup.id });
    expect(await load("107")).toMatchObject({ state: "accepted", orderId });
    await act(restaurantId, row.id, { action: "ready" }, client());
    await restoreSnapshot({ restaurantId, backupId: acceptedBackup.id });
    expect.soft(await db.stockMovement.findUnique({ where: { id: movement.id } })).toEqual(movement);
    expect.soft(await db.stockLevel.findUnique({ where: { ingredientId: movement.ingredientId } }))
      .toMatchObject({ qtyBase: level.qtyBase, totalValueCents: level.totalValueCents });
    expect.soft(await db.orderItem.count({ where: { orderId: orderId!, menuItemId } })).toBeGreaterThan(0);
    expect.soft(await load("107")).toMatchObject({ state: "ready", orderId });
    expect.soft(await db.payment.count({ where: { orderId: orderId! } })).toBe(1);
    expect.soft(await db.printJob.count({ where: { orderId: orderId! } })).toBeGreaterThan(0);
    expect.soft(await db.round.count({ where: { orderId: orderId! } })).toBe(1);
    expect.soft((await send(after, signedWith(after, rotated))).status).toBe(200);
    expect.soft(await db.rappiEvent.count({ where: { store: { restaurantId }, externalId: "108" } })).toBe(2);
    expect(Object.keys(backup.tableCounts).filter(name => name.startsWith("Rappi"))).toEqual([]);
  } finally { session.role = "platform_admin"; await setup({ webhookSecret: secret }); session.role = "operator"; }
});

it("m4 el acuse no espera al take y sólo se programa una aceptación", async () => {
  await update({ autoAccept: true });
  try {
    const raw = JSON.stringify(sample("109"));
    await Promise.all([send(raw), send(raw)]);
    expect((await load("109")).state).toBe("pending");
    expect(queued).toHaveLength(1);
    await queued.shift()!();
    expect((await load("109")).state).toBe("accepted");
    await cancel("109");
  } finally { await update({ autoAccept: false }); }
});

it("m2 limita ráfagas sin autenticar antes de leer los cuerpos", async () => {
  const sendUnsigned = () => webhook(new Request("http://localhost/api/webhooks/rappi", {
    method: "POST", headers: { "x-real-ip": "192.0.2.9" }, body: "{}",
  }));
  for (let i = 0; i < 120; i++) await sendUnsigned();
  expect((await sendUnsigned()).status).toBe(429);
});

it("I-2 el secreto de plataforma firma sólo su evento y sirve a varias tiendas sin llave propia", async () => {
  const { PUT, GET } = await import("@/app/api/admin/rappi/route");
  const put = (eventSecrets: object) => PUT(req("admin/rappi", { eventSecrets }, "PUT"));
  const key = randomUUID();
  expect((await put({ PING: key })).status).toBe(403);
  session.role = "platform_admin";
  const otherId = storeId + "2";
  try {
    const res = await put({ PING: key });
    expect(await res.json()).toEqual({ configuredEvents: ["PING"] });
    expect(await (await GET(req("admin/rappi"))).json()).toMatchObject({ configuredEvents: ["PING"], mode: "mock" });
    const saved = await db.platformConfig.findUniqueOrThrow({ where: { id: "singleton" } });
    expect(saved.rappiSecretsEnc).not.toContain(key);
    expect((await configure(req("admin/restaurants/" + other + "/rappi", { storeId: otherId }, "PUT"), ctx(other))).status).toBe(200);
    for (const store_id of [storeId, otherId]) {
      const ping = JSON.stringify({ store_id });
      expect((await send(ping, signedWith(ping, key))).status).toBe(200);
    }
    const raw = JSON.stringify(sample("110"));
    expect((await send(raw, signedWith(raw, key))).status).toBe(401);
    expect((await put({ UNKNOWN: key })).status).toBe(400);
  } finally {
    await put({ PING: null });
    session.role = "operator";
  }
});

it("I-4 conserva entregas sin identificador y no fabrica un destino de rechazo", async () => {
  const data = sample("111");
  const raw = JSON.stringify({ ...data, order_detail: { ...data.order_detail, order_id: null } });
  expect((await send(raw)).status).toBe(200);
  expect((await send(raw)).status).toBe(200);
  const rows = await db.rappiOrder.findMany({ where: { externalId: { startsWith: "missing:" }, store: { restaurantId } } });
  expect(rows).toHaveLength(1);
  expect(await listed(rows[0].id)).toMatchObject({ externalId: null, state: "unreadable" });
  expect(await (await decision(rows[0].id, reject)).json()).toEqual({ error: "missing_order_id" });
});

it("I-4 un reenvío corregido conserva el plazo y no duplica el pedido", async () => {
  const data = sample("112");
  const raw = JSON.stringify({ ...data, order_detail: { ...data.order_detail, items: [] } });
  expect((await send(raw)).status).toBe(200);
  const broken = await load("112");
  expect(await pending("112")).toMatchObject({ id: broken.id, state: "pending", deadlineAt: broken.deadlineAt, partialItems: [] });
});

it("I-5 productos con toppings, sin envío ni propina, INC y descuento del comercio en ambos ejes", async () => {
  const data = sample("201");
  const line = data.order_detail.items[0];
  await send(JSON.stringify({ ...data, order_detail: { ...data.order_detail, delivery_method: "marketplace",
    items: [{ ...line, quantity: 2, price: 20000, subitems: [
      { ...line, quantity: 2, price: 3000, subitems: [{ ...line, quantity: 2, price: 250 }] },
    ] }], totals: { total_order: 60000, charges: { shipping: 5000 }, other_totals: { tip: 2000 } },
    discounts: [{ amount_by_partner: 1000, amount_by_rappi: 0 }, { amount_by_partner: 0, amount_by_rappi: 500 },
      { amount_by_partner: 800, type: "shipping" }],
  } }));
  const row = await load("201");
  const fake = client();
  await act(restaurantId, row.id, accept, fake);
  try {
    for (const axis of ["pago", "pedido"] as const) {
      const scope = { restaurantId, start: row.createdAt, end: new Date(Date.now()+60000), cutoffHour: 0,
        tax: { kind: "inc", pct: 8 } as const, axis, dims: { canal: "rappi" as const } };
      expect.soft(await loadChannels(db, scope)).toMatchObject([{ channel: "rappi", orders: 1, netCents: 4900000 }]);
      expect.soft(await loadProducts(db, scope)).toMatchObject([{ grossCents: 5400000, netCents: 4900000 }]);
      expect.soft(await loadTotals(db, scope)).toMatchObject({ discountCents: 100000, tipCents: 0, netCents: 4900000 });
      expect.soft(await loadMethods(db, scope)).toMatchObject([{ method: "rappi", amountCents: 5300000 }]);
    }
  } finally { await cancel("201"); }
});

it("I-1 agotados los avisos se puede confirmar por fuera sin un cuarto envío", async () => {
  const row = await pending("202");
  const fake = client();
  await act(restaurantId, row.id, accept, fake);
  vi.mocked(fake.ready).mockRejectedValue(new Error("timeout"));
  for (let i = 0; i < 3; i++) await expect(act(restaurantId, row.id, { action: "ready" }, fake)).rejects.toThrow("rappi_uncertain");
  const uncertain = await listed(row.id);
  expect((await decision(row.id, { action: "resolve", confirmed: false, attempt: uncertain.attempt })).status).toBe(200);
  const manual = await listed(row.id);
  expect(manual).toMatchObject({ state: "ready_manual", lastError: "ready_limit" });
  expect(manual.attempt).not.toBe(uncertain.attempt);
  await expect(act(restaurantId, row.id, { action: "ready" }, fake)).rejects.toThrow("ready_limit");
  vi.mocked(fake.events).mockResolvedValue(["ready_for_pick_up"]);
  expect((await act(restaurantId, row.id, { action: "check", attempt: manual.attempt }, fake)).state).toBe("ready");
  expect(fake.ready).toHaveBeenCalledTimes(3);
  await cancel("202");
});

it("I-1 el historial no revierte una cancelación y deja visible el resultado de la decisión manual", async () => {
  const fake = client();
  const row = await pending("203");
  vi.mocked(fake.take).mockRejectedValue(new RappiError("rappi_transition", 502));
  await expect(act(restaurantId, row.id, accept, fake)).rejects.toThrow("rappi_transition");
  const review = await listed(row.id);
  expect((await decision(row.id, { action: "resolve", attempt: review.attempt, confirmed: false })).status).toBe(200);
  expect(await load("203")).toMatchObject({ state: "pending", orderId: null });
  const audit = await db.auditEvent.findFirstOrThrow({ where: { targetId: row.id, kind: "rappi.resolve" } });
  expect.soft(audit.summary).toContain("no aceptó");
  await expect(act(restaurantId, row.id, accept, fake)).rejects.toThrow("rappi_transition");
  const again = await listed(row.id);
  vi.mocked(fake.events).mockResolvedValue(["taken_visible_order", "cancel_without_charges"]);
  expect(await act(restaurantId, row.id, { action: "check", attempt: again.attempt }, fake))
    .toMatchObject({ state: "cancelled", orderId: null });
});

it("m-A un ilegible sin id vence y puede descartarse una única vez con auditoría", async () => {
  for (const n of [1, 2]) {
    const sampleOrder = sample("990");
    const raw = JSON.stringify({ ...sampleOrder, n, order_detail: { ...sampleOrder.order_detail, order_id: null } });
    expect((await send(raw)).status).toBe(200);
    const row = await db.rappiOrder.findFirstOrThrow({ where: { store: { restaurantId },
      state: "unreadable", externalId: { startsWith: "missing:" } }, orderBy: { id: "desc" } });
    if (n === 1) {
      await db.rappiOrder.update({ where: { id: row.id }, data: { deadlineAt: new Date(0) } });
      expect.soft(await listed(row.id)).toBeUndefined();
    } else {
      const results = await Promise.all([decision(row.id, { action: "discard" }), decision(row.id, { action: "discard" })]);
      expect(results.map(r => r.status).sort()).toEqual([200,409]);
      expect(await listed(row.id)).toBeUndefined();
      expect(await db.auditEvent.count({ where: { restaurantId, kind: "rappi.discard", targetId: row.id } })).toBe(1);
    }
  }
  expect((await decision((await pending("991")).id, { action: "discard" })).status).toBe(409);
});

it("m-B tras 120 firmas inválidas en la misma IP sigue entrando un pedido válido", async () => {
  const raw = JSON.stringify(sample("992"));
  const post = (sig: string) => webhook(new Request("http://localhost/api/webhooks/rappi", {
    method: "POST", headers: { "x-real-ip": "192.0.2.99", "Rappi-Signature": sig }, body: raw,
  }));
  for (let i = 0; i < 120; i++) await post("bad");
  expect((await post("bad")).status).toBe(429);
  expect((await post(signature(raw))).status).toBe(200);
  expect((await load("992")).state).toBe("pending");
});

it("HTTP contra un servidor local de Rappi, con 401, rechazo 202 y GET consumidor", async () => {
  const paths: string[] = [];
  let tokens = 0;
  const server = createServer((req, res) => {
    paths.push(req.method + " " + req.url);
    if (req.url?.endsWith("/integrations/")) {
      res.end(JSON.stringify({ access_token: String(++tokens), expires_in: 86400 }));
    } else if (req.headers["x-authorization"] !== "Bearer 2") {
      res.writeHead(401).end();
    } else if (req.url?.endsWith("/events")) res.end(JSON.stringify([{ event: "taken_visible_order" }]));
    else if (req.method === "GET") res.end(JSON.stringify(reference));
    else res.writeHead(req.url?.endsWith("reject") ? 202 : 200).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const fake = httpClient({ mode: "dev", country: "CO", clientId: "x", clientSecret: "y" },
      (url, options) => fetch("http://127.0.0.1:" + address.port + new URL(String(url)).pathname, options));
    await fake.take("1", "2", 10);
    await fake.reject("1", "3", reject.rejection);
    await fake.ready("1", "2");
    expect(await fake.orders("1")).toEqual(reference);
    expect(tokens).toBe(2);
    expect(paths.slice(-4)).toEqual(["PUT /restaurants/orders/v1/stores/1/orders/2/cooking_time/10/take",
      "PUT /restaurants/orders/v1/stores/1/orders/3/cancel_type/STORE_CLOSED/reject",
      "POST /restaurants/orders/v1/stores/1/orders/2/ready-for-pickup", "GET /restaurants/orders/v1/stores/1/orders"]);
    expect(await fake.events("2")).toEqual(["taken_visible_order"]);
    expect(paths.at(-1)).toBe("GET /api/v2/restaurants-integrations-public-api/orders/2/events");
  } finally { server.close(); }
});

it("R-3 sólo producción de cocina sobre un Rappi pagado, nunca anulación ni cortesía local", async()=>{
  const row = await pending("930010");
  const {orderId} = await act(restaurantId,row.id,accept,client());
  const item = await db.orderItem.findFirstOrThrow({where:{orderId:orderId!}});
  const line = (data:object)=>patchItem(req("operator/order-items/"+item.id,data,"PATCH"),ctx(item.id));
  const reason="Sin existencias";
  const {slug}=await db.restaurant.findUniqueOrThrow({where:{id:restaurantId}});
  const context={params:Promise.resolve({slug,orderId:orderId!})};
  const base="tenant/"+slug+"/orders/"+orderId+"/";
  const lookup=req(base+"invoice-customer",{docType:"CC",docNumber:"12345678"},"POST");
  expect.soft((await requestInvoice(req(base+"invoice-request",{},"POST"),context)).status).toBe(409);
  expect.soft((await lookupCustomer(lookup,context)).status).toBe(409);
  expect((await moveOrder(req("operator/orders/"+orderId+"/move",{targetTableId:"otra"},"POST"),ctx(orderId!))).status).toBe(409);
  expect(await removeOrderDiscount({orderId:orderId!,restaurantId})).toBe(false);
  for(const r of [
    await line({cancel:{kind:"cancel",reason,markUnavailable:true}}),
    await line({cancel:{kind:"comp",reason}}),
    await patchRound(req("operator/rounds/"+item.roundId,{status:"cancelled",reason},"PATCH"),ctx(item.roundId!)),
    await patchOrder(req("operator/orders/"+orderId,{status:"cancelled"},"PATCH"),ctx(orderId!)),
  ]) {
    expect.soft(r.status).toBe(409);
    expect.soft(await r.json()).toMatchObject({error:"rappi_managed"});
  }
  expect((await line({kitchenStatus:"ready"})).status).toBe(200);
  expect(await db.orderItem.findUnique({where:{id:item.id}})).toMatchObject({cancelledAt:null,kitchenStatus:"ready"});
  expect(await db.order.findUnique({where:{id:orderId!}})).toMatchObject({status:"paid",isRappi:true});
  await cancel("930010");
  expect((await line({served:true})).status).toBe(409);
});
it("R-2 vence a la vista, acuse único y cancelación posterior independiente",async()=>{
  const row=await pending("930011");
  await db.rappiOrder.update({where:{id:row.id},data:{deadlineAt:new Date(0)}});
  const read=async()=>((await (await inbox(req(api+"orders?notices=1"))).json()).orders as {id:string;notice:string}[]).find(o=>o.id===row.id);
  const ack=(notice:string)=>decision(row.id,{action:"ack",notice});
  expect(await read()).toMatchObject({state:"expired",notice:"expired"});
  expect((await ack("cancelled")).status).toBe(409);
  expect((await Promise.all([ack("expired"),ack("expired")])).map(r=>r.status).sort()).toEqual([200,409]);
  expect(await read()).toBeUndefined();
  await cancel("930011");
  expect(await read()).toMatchObject({state:"cancelled",notice:"cancelled"});
  expect((await ack("expired")).status).toBe(409);
  expect((await ack("cancelled")).status).toBe(200);
  expect(await read()).toBeUndefined();
});

it.each(["accept","reject"])("R-2 una decisión %s se avisa sólo en los demás dispositivos",async(action)=>{
  const row=await pending(action==="accept"?"930012":"930013");
  const key=randomUUID();
  const post=req(api+"orders/"+row.id,action==="accept"?accept:reject,"POST");
  post.headers.set("X-Rappi-Device",key);
  const read=async(device:string)=>{
    const request=req(api+"orders?notices=1");
    request.headers.set("X-Rappi-Device",device);
    const result=await (await inbox(request)).json();
    expect(JSON.stringify(result)).not.toContain(key);
    return result.orders.find((o:{id:string})=>o.id===row.id);
  };
  expect((await decide(post,ctx(row.id))).status).toBe(200);
  const notice=action==="accept"?"accepted":"rejected";
  expect((await read(key))?.notice).toBeFalsy();
  expect(await read(randomUUID())).toMatchObject({notice,decisionActor:"fake"});
  if(action==="accept") {
    await act(restaurantId,row.id,{action:"ready"},client(),"otra persona");
    expect(await read(randomUUID())).toMatchObject({state:"ready",notice,decisionActor:"fake"});
  }
  expect((await decision(row.id,{action:"ack",notice})).status).toBe(200);
  expect(await read(randomUUID())).toBeUndefined();
  expect((await load(row.externalId)).state).toBe(action==="accept"?"ready":"rejected");
});
