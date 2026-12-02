import { afterEach, expect, it, vi } from "vitest";
import { POST } from "./route";

const m = vi.hoisted(() => ({ findMany: vi.fn(), update: vi.fn(), render: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: { restaurant: { findMany: m.findMany, update: m.update } } }));
vi.mock("@/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("@/lib/planCatalog", () => ({ getPlanCatalog: async () => [] }));
vi.mock("@/lib/mailer", () => ({ renderMembershipReminderEmail: m.render, sendEmail: async () => true }));
vi.mock("@/lib/auditLog", () => ({ recordAuditEvent: vi.fn() }));

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.resetAllMocks(); });

it.each([
  ["2026-11-29T10:30:00Z", "T-7", true], ["2026-12-03T10:30:00Z", "T-3", true],
  ["2026-12-06T10:30:00Z", "T-0", true], ["2026-12-06T23:59:00Z", "T-0", true],
  ["2026-12-07T23:00:00Z", "overdue", true], ["2026-12-08T01:00:00Z", "overdue", false],
  ["2026-12-13T10:30:00Z", "suspended", false],
] as const)("at %s sends %s to the appropriate tenants", async (timestamp, kind, covered) => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(timestamp));
  vi.stubEnv("CRON_SECRET", "demo");
  const periodEndsAt = new Date("2026-12-06T00:00:00Z");
  const base = { periodEndsAt, plan: "pro", monthlyPriceCents: 1000, users: [{ email: "demo@example.test" }] };
  m.findMany.mockResolvedValue([
    { ...base, id: "manual", billingSubscription: null },
    { ...base, id: "debit", billingSubscription: { status: "active", kushkiSubscriptionId: "sub", canceledAt: null, failedAttempts: 0, nextChargeAt: periodEndsAt } },
  ]);
  m.render.mockResolvedValue({ subject: "", html: "", text: "" });
  const request = new Request("http://localhost", { method: "POST", headers: { "x-cron-secret": "demo" } });
  const response = await (POST as (req: Request) => Promise<Response>)(request);
  const sent = covered ? 1 : 2;
  expect(await response.json()).toMatchObject({ sent, byKind: { [kind]: sent }, suspended: kind === "suspended" ? 2 : 0 });
  expect(m.update.mock.calls.map(([args]) => args.where.id)).toEqual(covered ? ["manual"] : ["manual", "debit"]);
});
