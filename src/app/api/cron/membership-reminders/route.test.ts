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
  [7, "T-7"], [3, "T-3"], [0, "T-0"], [-1, "overdue"], [-7, "suspended"],
] as const)("keeps the %i day reminder only where appropriate", async (days, kind) => {
  vi.useFakeTimers();
  const now = new Date("2026-12-10T12:00:00Z");
  vi.setSystemTime(now);
  vi.stubEnv("CRON_SECRET", "demo");
  const periodEndsAt = new Date(+now + days * 86400000);
  const base = { periodEndsAt, plan: "pro", monthlyPriceCents: 1000, users: [{ email: "demo@example.test" }] };
  m.findMany.mockResolvedValue([
    { ...base, id: "manual", billingSubscription: null },
    { ...base, id: "debit", billingSubscription: { status: "active", canceledAt: null, failedAttempts: 0, nextChargeAt: periodEndsAt } },
  ]);
  m.render.mockResolvedValue({ subject: "", html: "", text: "" });
  const request = new Request("http://localhost", { method: "POST", headers: { "x-cron-secret": "demo" } });
  const response = await (POST as (req: Request) => Promise<Response>)(request);
  const sent = days >= 0 ? 1 : 2;
  expect(await response.json()).toMatchObject({ sent, byKind: { [kind]: sent }, suspended: days === -7 ? 2 : 0 });
  expect(m.update.mock.calls.map(([args]) => args.where.id)).toEqual(days >= 0 ? ["manual"] : ["manual", "debit"]);
});
