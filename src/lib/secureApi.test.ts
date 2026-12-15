import { beforeEach, describe, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({
  context: vi.fn(), access: vi.fn(), tableAccess: vi.fn(), rate: vi.fn(),
  restaurant: vi.fn(), payment: vi.fn(),
}));
vi.mock("./db", () => ({ db: { restaurant: { findUnique: h.restaurant }, payment: { findUnique: h.payment } } }));
vi.mock("./activeRestaurant", () => ({ getActiveContext: h.context }));
vi.mock("./guestAccess", () => ({ canAccessOrder: h.access, canAccessTable: h.tableAccess }));
vi.mock("./rateLimit", () => ({ rateLimit: h.rate }));
import { secureApi } from "./secureApi";
import { PendingPaymentInFlightError } from "./payments/paymentInFlight";
import { CancellationPermissionError } from "./orders/cancellationPolicy";
import { OrderInvoicedError } from "./orders/orderInvoicedError";
import { staffForRestaurant, COLLECTOR_ROLES } from "./staffAccess";
beforeEach(() => {
  vi.clearAllMocks(); h.rate.mockResolvedValue(true); h.context.mockResolvedValue(null);
  h.access.mockResolvedValue(false); h.tableAccess.mockResolvedValue(false);
  h.restaurant.mockResolvedValue({ id: "rest-a", suspended: false, enabledPaymentMethods: ["cash"] });
});
const invoke = (path: string, body: unknown, method = "POST", headers: Record<string, string> = {}) => {
  const handler = vi.fn(async () => new Response("ok"));
  const result = secureApi(handler)(new Request(`http://localhost${path}`, { method, headers: { host: "localhost", "content-type": "application/json", ...headers }, ...(method === "GET" ? {} : { body: JSON.stringify(body) }) }));
  return { result, handler };
};
describe("HTTP authorization boundaries", () => {
  it("blocks a foreign origin before work or writes", async () => {
    const { result, handler } = invoke("/api/operator/settings", {}, "POST", { origin: "https://foreign.test" });
    expect((await result).status).toBe(403); expect(handler).not.toHaveBeenCalled(); expect(h.rate).not.toHaveBeenCalled();
  });
  it("never dispatches an unowned order", async () => {
    const { result, handler } = invoke("/api/tenant/local/pay", { orderId: "other-order", method: "cash" });
    expect((await result).status).toBe(403); expect(handler).not.toHaveBeenCalled();
    expect(h.access).toHaveBeenCalledWith("rest-a", "other-order");
  });
  it("el efectivo (cash, o demo_cash del front viejo) respeta el toggle «cash» del comercio", async () => {
    h.access.mockResolvedValue(true);
    for (const method of ["cash", "demo_cash"]) {
      const allowed = invoke("/api/tenant/local/pay", { orderId: "o", method });
      expect((await allowed.result).status).toBe(200); expect(allowed.handler).toHaveBeenCalled();
    }
    h.restaurant.mockResolvedValue({ id: "rest-a", suspended: false, enabledPaymentMethods: ["kushki_card"] });
    for (const method of ["cash", "demo_cash"]) {
      const blocked = invoke("/api/tenant/local/pay", { orderId: "o", method });
      expect((await blocked.result).status).toBe(403); expect(blocked.handler).not.toHaveBeenCalled();
    }
  });
  it("blocks a disabled payment method even with a valid order capability", async () => {
    h.access.mockResolvedValue(true);
    const { result, handler } = invoke("/api/tenant/local/pay/kushki-charge", { orderId: "o", method: "kushki_card" });
    expect((await result).status).toBe(403); expect(handler).not.toHaveBeenCalled();
  });
  it("requires a staff identity for operator requests", async () => {
    const { result, handler } = invoke("/api/operator/dian", {}, "GET");
    expect((await result).status).toBe(401); expect(handler).not.toHaveBeenCalled();
  });
  it("staff from another restaurant cannot collect, even if they know the order", async () => {
    h.context.mockResolvedValue({ restaurantId: "rest-b", session: { user: { id: "staff", role: "operator" } } });
    expect(await staffForRestaurant("rest-a", COLLECTOR_ROLES)).toBeNull();
  });
  it("group administrators can collect only inside the active restaurant", async () => {
    h.context.mockResolvedValue({ restaurantId: "rest-a", session: { user: { id: "group", role: "group_admin" } } });
    expect((await staffForRestaurant("rest-a", COLLECTOR_ROLES))?.user.id).toBe("group");
    expect(await staffForRestaurant("rest-b", COLLECTOR_ROLES)).toBeNull();
  });
  it("rate limits fail closed and carry a retry hint", async () => {
    h.rate.mockResolvedValue(false);
    const { result, handler } = invoke("/api/tenant/local/diner/login", {});
    const response = await result;
    expect(response.status).toBe(429); expect(response.headers.get("Retry-After")).toBe("60"); expect(handler).not.toHaveBeenCalled();
  });
});
describe("rutas costosas", () => {
  const expensiveLimit = () => h.rate.mock.calls.find(([subject]) => String(subject).startsWith("api:"))?.[1];
  it("las rutas de importación, OCR e insights llevan el límite estricto", async () => {
    for (const path of ["/api/crm/import", "/api/operator/menu/import/confirm", "/api/operator/inventory-import",
      "/api/operator/onboarding/ocr-rut", "/api/operator/onboarding/ocr-bank-cert", "/api/operator/insights/conversations/abc123"]) {
      vi.clearAllMocks(); h.rate.mockResolvedValue(true); h.context.mockResolvedValue(null);
      await invoke(path, {}).result;
      expect(expensiveLimit(), path).toBe(20);
    }
  });
  it("un id que contiene «ocr», «import» o «insights» no vuelve costosa una ruta (ni pide el comercio activo)", async () => {
    for (const path of ["/api/admin/whatsapp/chats/cmxomocr1003z1rolerk8rzcr", "/api/crm/leads/cmximport9x2k1/convert", "/api/admin/whatsapp/proposals/cinsightsq81z"]) {
      vi.clearAllMocks(); h.rate.mockResolvedValue(true);
      h.context.mockRejectedValue(new Error("cookies outside request scope"));
      const { result, handler } = invoke(path, {});
      expect((await result).status, path).toBe(200);
      expect(handler).toHaveBeenCalled();
      expect(expensiveLimit(), path).toBe(120);
      expect(h.context).not.toHaveBeenCalled();
    }
  });
});

describe("errores de cobro", () => {
  beforeEach(() => {
    h.context.mockResolvedValue({ restaurantId: "rest-a", session: { user: { id: "admin", role: "operator" } } });
  });
  it("denied prepared-dish cancellations return a translatable 403, not an internal error", async () => {
    const response = await secureApi(async () => { throw new CancellationPermissionError(); })(
      new Request("http://localhost/api/operator/order-items/dish", { method: "GET" }),
    );
    expect(response.status).toBe(403);
    const body = await response.json();
    expect(body.error).toBe("cancellation_admin_required");
    expect(response.headers.get("X-Request-Id")).toBe(body.requestId);
  });
  it("un pago en línea en curso sale como 409 pending_payment_in_flight con qué pago es (no operation_conflict)", async () => {
    const pending = { paymentId: "pse-1", method: "kushki_pse" as const, amountCents: 69_817_000, tipCents: 6_347_000, createdAt: "2026-09-25T19:03:18.000Z" };
    const handler = vi.fn(async () => { throw new PendingPaymentInFlightError(pending); });
    const response = await secureApi(handler)(new Request("http://localhost/api/operator/orders/o/settle-credit", { method: "GET" }));
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body).toMatchObject({ error: "pending_payment_in_flight", pending });
    expect(response.headers.get("X-Request-Id")).toBe(body.requestId);
  });
  it("una cuenta ya facturada sale como 409 order_invoiced con qué factura la cierra", async () => {
    const invoice = { invoiceId: "inv-1", documentNumber: "FESM6490" };
    const handler = vi.fn(async () => { throw new OrderInvoicedError(invoice); });
    const response = await secureApi(handler)(new Request("http://localhost/api/operator/order-items", { method: "GET" }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "order_invoiced", invoice });
  });
  it("el trigger de reserva sigue siendo un operation_conflict genérico", async () => {
    const handler = vi.fn(async () => { throw new Error("ERROR: amount_exceeds_outstanding"); });
    const response = await secureApi(handler)(new Request("http://localhost/api/operator/orders/o/settle-credit", { method: "GET" }));
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe("operation_conflict");
  });
});
