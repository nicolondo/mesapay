import { createHmac, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { once } from "node:events";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { decrypt } from "@/lib/crypto";
import { act } from "@/lib/rappi/orders";
import { pollStore, receive } from "@/lib/rappi/receive";
import { RappiError } from "@/lib/rappi/contract";
import { httpClient, type RappiClient } from "@/lib/rappi/client";
import { POST as webhook } from "@/app/api/webhooks/rappi/route";
import { PUT as configure, GET as listStores } from "@/app/api/admin/restaurants/[id]/rappi/route";
import { PUT as map, DELETE as forget } from "@/app/api/operator/rappi/mappings/route";
import { GET as inbox } from "@/app/api/operator/rappi/orders/route";
import { GET as cancellations } from "@/app/api/operator/rappi/cancellations/route";
import { POST as decide } from "@/app/api/operator/rappi/orders/[id]/route";
import { issueInvoiceOnPaid } from "@/lib/invoiceOnPaid";
import { computeOpenShiftMetrics } from "@/lib/shift";
import { computeTaxSummary, loadSalesPostingOrders } from "@/lib/erp/accountingData";
import { loadDashboardSales } from "@/lib/reports/dashboardSalesQuery";
import { loadChannels } from "@/lib/salesAnalysis/queries";
import { consumeOrderStock } from "@/lib/erp/consumption";
import sandbox from "./fixtures/rappi/anexo-pedido-sandbox-dev.json";
import reference from "./fixtures/rappi/anexo-pedido-get-orders.json";

const session = vi.hoisted(() => {
  process.env.MESAPAY_SECRET_KEY = "a1".repeat(32);
  process.env.RAPPI_MODE = "mock";
  return { restaurantId: "", role: "operator", id: "fake" };
});
vi.mock("@/auth", () => ({ auth: async () => ({ user: session }) }));
vi.mock("@/lib/activeRestaurant", () => ({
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
  ready: vi.fn(async () => {}), orders: vi.fn(async () => []) });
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
    expect(decrypt((await update({})).webhookSecretEnc)).toBe(secret);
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
    expect(events.filter(e => decrypt(e.rawEnc) === raw)).toHaveLength(2);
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
    expect((await decision(row.id, { action: "accept", minutes: 21 })).status).toBe(400);
    expect((await decision(row.id, accept)).status).toBe(200);
    const orderId = (await load("12")).orderId!;
    const local = await db.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true, payments: true } });
    expect(local).toMatchObject({ status: "paid", isRappi: true, totalCents: 20418037, payments: [{ method: "rappi", amountCents: 20418037 }] });
    expect(local.items.find(i => i.station === "bar")).toMatchObject({ menuItemId, priceCentsSnapshot: 2890000, modifierSelections: { extra: ["Queso", "Queso"] } });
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
      .toMatchObject([{ channel: "rappi", netCents: 20418037, orders: 1 }]);
    expect((await decision(row.id, { action: "ready" })).status).toBe(200);
    expect((await decision(row.id, { action: "ready" })).status).toBe(409);
    await cancel("12");
    expect(await db.round.findFirst({ where: { orderId } })).toMatchObject({ status: "cancelled" });
    expect(await db.orderItem.count({ where: { orderId, cancelledAt: null } })).toBe(0);
    session.role = "kitchen";
    expect((await (await cancellations(req(api + "cancellations"))).json()).cancellations[0].orderId).toBe(orderId);
    session.role = "operator";
    await update({ consumeStock: true, autoAccept: true });
    order.order_detail.order_id = "13";
    await send(JSON.stringify(order));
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

it("HTTP contra un servidor local de Rappi, con 401, rechazo 202 y GET consumidor", async () => {
  const paths: string[] = [];
  let tokens = 0;
  const server = createServer((req, res) => {
    paths.push(req.method + " " + req.url);
    if (req.url?.endsWith("/integrations/")) {
      res.end(JSON.stringify({ access_token: String(++tokens), expires_in: 86400 }));
    } else if (req.headers["x-authorization"] !== "Bearer 2") {
      res.writeHead(401).end();
    } else if (req.method === "GET") res.end(JSON.stringify(reference));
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
  } finally { server.close(); }
});
