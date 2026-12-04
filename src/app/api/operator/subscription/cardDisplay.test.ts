import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "./activate/route";
import { PATCH } from "./card/route";

const m = vi.hoisted(() => ({
  tenant: vi.fn(), subscription: vi.fn(), update: vi.fn(),
  create: vi.fn(), replace: vi.fn(), initial: vi.fn(), scheduled: vi.fn(), charge: vi.fn(),
}));
vi.mock("@/auth", () => ({ auth: async () => ({ user: { role: "operator" } }) }));
vi.mock("@/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("@/lib/activeRestaurant", () => ({ getActiveRestaurantId: async () => "demo" }));
vi.mock("@/lib/db", () => ({ db: {
  restaurant: { findUnique: m.tenant },
  billingSubscription: { findUnique: m.subscription, update: m.update },
} }));
vi.mock("@/lib/platformConfig", () => ({ getRestaurantKushkiMode: async () => "mock" }));
vi.mock("@/lib/payments/subscription", () => ({ getSubscriptionProvider: async () => ({
  createCardSubscription: m.create, updateSubscriptionCard: m.replace, chargeSubscriptionNow: m.charge,
}) }));
vi.mock("@/lib/billing/subscription", () => ({
  resolvePlanPrice: async () => 10000, addMonthsIso: () => "2030-01-01",
  applyInitialCharge: m.initial, applySubscriptionWithoutCharge: m.scheduled,
}));
vi.mock("@/lib/billing/countries", () => ({ getCurrencyForCountry: async () => "COP" }));
vi.mock("@/lib/auditLog", () => ({ recordAuditEvent: vi.fn() }));

const cardDisplay = { last4: "0001", expMonth: 12, expYear: 2031 };
const empty = { brand: null, last4: null, expMonth: null, expYear: null };
function request(method: string) {
  return new Request("http://localhost", {
    method, body: JSON.stringify({ token: "demo-token", planTier: "pro", cardDisplay }),
  });
}
beforeEach(() => {
  vi.resetAllMocks();
  m.create.mockResolvedValue({ subscriptionId: "demo-sub", card: empty });
  m.charge.mockResolvedValue({ status: "approved", transactionId: "demo-charge" });
});
it.each([true, false])("passes display fields to persistence on activation, future period = %s", async future => {
  m.tenant.mockResolvedValue({ periodEndsAt: future ? new Date(Date.now() + 86400000) : null });
  const response = await (POST as (r: Request) => Promise<Response>)(request("POST"));
  expect(response.status).toBe(200);
  expect(future ? m.scheduled : m.initial).toHaveBeenCalledWith(expect.objectContaining({
    card: { brand: null, ...cardDisplay },
  }));
  expect(m.create.mock.calls[0][0]).not.toHaveProperty("cardDisplay");
});
it("persists the replacement card even when the provider omits its details", async () => {
  m.subscription.mockResolvedValue({ status: "active", kushkiSubscriptionId: "demo-sub", restaurant: {} });
  m.replace.mockResolvedValue({ card: { ...empty, brand: "Visa" } });
  const response = await (PATCH as (r: Request) => Promise<Response>)(request("PATCH"));
  expect(response.status).toBe(200);
  expect(m.update).toHaveBeenCalledWith({
    where: { restaurantId: "demo" },
    data: { cardBrand: "Visa", cardLast4: "0001", cardExpMonth: 12, cardExpYear: 2031 },
  });
});
