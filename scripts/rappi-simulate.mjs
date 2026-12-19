// Sólo loopback. No carga .env ni escribe la configuración de ningún comercio.
import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";

const [variant = "sandbox", store, id] = process.argv.slice(2);
const port = Number(process.env.RAPPI_SIM_PORT || 3300);
const secret = process.env.RAPPI_SIM_SECRET;
if (!secret || !Number.isInteger(port) || port < 1 || port > 65535 ||
    !["sandbox", "reference", "cash", "scheduled", "unschedule", "cancel", "ping", "unreadable", "bistro", "double", "missing"].includes(variant))
  throw new Error("RAPPI_SIM_SECRET=... node scripts/rappi-simulate.mjs sandbox|reference|cash|scheduled|unschedule|cancel|ping|unreadable|bistro|double|missing [store] [order]");
const fixture = variant === "reference" ? "get-orders" : "sandbox-dev";
const file = new URL("../integration/fixtures/rappi/anexo-pedido-" + fixture + ".json", import.meta.url);
const sample = JSON.parse(await readFile(file, "utf8"));
let payload = Array.isArray(sample) ? sample[0] : sample;
const storeId = store || payload.store.internal_id;
const orderId = id || payload.order_detail.order_id;
if (![storeId, orderId].every(x => /^\d{1,40}$/.test(x))) throw new Error("invalid_id");
payload.store.internal_id = storeId;
payload.order_detail.order_id = orderId;
if (variant === "ping") payload = { store_id: storeId };
if (variant === "cancel") payload = { store_id: storeId, event: "canceled_with_charge", order_id: orderId };
if (variant === "unschedule") payload = {
  order_detail: { store_id: storeId, order_id: orderId, place_at: "2026-07-22 17:35:00" }, action: "cancelled",
};
if (variant === "scheduled") {
  payload.action = "scheduled";
  payload.order_detail.place_at = "2026-07-22 17:35:00";
  payload.order_detail.totals = { total_order: 0, total_to_pay: 0, charges: {}, other_totals: { tip: 0 } };
  payload.order_detail.items = [{ price: 0, name: "Prueba 1", quantity: 1, sku: null }];
}
if (variant === "double" || variant === "bistro" || variant === "missing") {
  payload.customer = { first_name: "Lucía" };
  Object.assign(payload.order_detail, {
    order_id: variant === "missing" ? null : orderId, discounts: [], delivery_method: "delivery", payment_method: "cc",
    min_cooking_time: 5, max_cooking_time: 45, cooking_time: 15,
    totals: { total_products: 40500, total_order: 40500, total_to_pay: 0, total_discounts: 0, charges: { shipping: 4500 }, other_totals: { tip: 2000 } },
    items: [
      { id: "53261", sku: "HAM-01", name: "Hamburguesa de la casa", quantity: 1, price: 28000, comments: "Sin cebolla, por favor",
        subitems: [{ id: "7043", sku: null, name: "Queso costeño", quantity: 1, price: 3500 }] },
      { id: "53274", sku: "BEB-04", name: "Limonada de coco", quantity: 1, price: 9000 },
    ],
  });
}
if (variant === "double") {
  payload.order_detail.items[0].quantity = 2;
  payload.order_detail.totals.total_products = payload.order_detail.totals.total_order = 72000;
}
if (variant === "unreadable") payload.order_detail.items[0].quantity = 0;
if (variant === "cash") {
  payload.order_detail.delivery_method = "marketplace";
  payload.order_detail.payment_method = "cash";
  payload.order_detail.totals.total_to_pay = payload.order_detail.totals.total_order;
}
const body = JSON.stringify(payload);
const t = Math.floor(Date.now() / 1000);
const sign = createHmac("sha256", secret).update(t + "." + body).digest("hex");
const result = await fetch("http://127.0.0.1:" + port + "/api/webhooks/rappi", {
  method: "POST", body, redirect: "error", signal: AbortSignal.timeout(30000),
  headers: { "content-type": "application/json", "Rappi-Signature": "t=" + t + ",sign=" + sign },
});
console.log({ variant, storeId, orderId, status: result.status });
if (!result.ok) process.exitCode = 1;
