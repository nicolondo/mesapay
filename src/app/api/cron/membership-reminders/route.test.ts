import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST } from "./route";

const m = vi.hoisted(() => ({
  findMany: vi.fn(), update: vi.fn(), render: vi.fn(), send: vi.fn(), audit: vi.fn(), createMany: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ db: {
  restaurant: { findMany: m.findMany, update: m.update },
  auditEvent: { createMany: m.createMany },
} }));
vi.mock("@/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("@/lib/planCatalog", () => ({ getPlanCatalog: async () => [] }));
vi.mock("@/lib/mailer", () => ({ renderMembershipReminderEmail: m.render, sendEmail: m.send }));
vi.mock("@/lib/auditLog", () => ({ recordAuditEvent: m.audit }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("CRON_SECRET", "demo");
  m.render.mockResolvedValue({ subject: "", html: "", text: "" });
  m.send.mockResolvedValue(true);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.resetAllMocks(); });

async function runCron() {
  const request = new Request("http://localhost", { method: "POST", headers: { "x-cron-secret": "demo" } });
  const response = await (POST as (req: Request) => Promise<Response>)(request);
  expect(response.status).toBe(200);
  return response.json();
}

it.each([
  ["2026-11-29T10:30:00Z", "T-7"], ["2026-12-03T10:30:00Z", "T-3"],
  ["2026-12-06T10:30:00Z", "T-0"], ["2026-12-06T23:59:00Z", "T-0"],
  ["2026-12-07T23:00:00Z", "overdue"], ["2026-12-08T01:00:00Z", "overdue"],
  ["2026-12-13T10:30:00Z", "suspended"],
] as const)("at %s sends %s only to the manually billed tenant", async (timestamp, kind) => {
  vi.setSystemTime(new Date(timestamp));
  const periodEndsAt = new Date("2026-12-06T00:00:00Z");
  const base = { periodEndsAt, plan: "pro", monthlyPriceCents: 1000, users: [{ email: "demo@example.test" }] };
  m.findMany.mockResolvedValue([
    { ...base, id: "manual", billingSubscription: null },
    { ...base, id: "debit", billingSubscription: { status: "active", kushkiSubscriptionId: "sub", canceledAt: null, failedAttempts: 0, nextChargeAt: periodEndsAt } },
  ]);
  expect(await runCron()).toMatchObject({ sent: 1, byKind: { [kind]: 1 }, suspended: kind === "suspended" ? 1 : 0 });
  expect(m.update.mock.calls.map(([args]) => args.where.id)).toEqual(["manual"]);
});

const day = 86_400_000;
const periodEndsAt = new Date("2026-12-06T05:00:00-05:00");
const healthy = { status: "active", kushkiSubscriptionId: "sub", canceledAt: null, failedAttempts: 0, nextChargeAt: periodEndsAt };
const merchant = {
  id: "r1", name: "Demo", country: "co", plan: "pro", monthlyPriceCents: 1000, suspended: false,
  periodEndsAt, billingSubscription: healthy, users: [{ email: "demo@example.test" }],
};
const situations = {
  healthy: {},
  failed: { billingSubscription: { ...healthy, failedAttempts: 1 } },
  canceled: { billingSubscription: { ...healthy, canceledAt: periodEndsAt } },
  manual: { billingSubscription: null },
  trial: { plan: "trial" },
  suspended: { suspended: true },
};
const hold = "membership.suspend_held";
const suspend = "membership.suspend";

it.each([
  // Días desde el fin del período a las 09:00 Bogotá, cuatro horas después de la hora de corte.
  ["healthy", 1, null, 0, 0, null],
  ["healthy", 2, null, 0, 0, null], // Cron del 8-dic, ya pasaron las 48 horas.
  ["healthy", 6, null, 0, 0, null],
  ["healthy", 7, null, 0, 1, hold],
  ["healthy", 8, null, 0, 1, hold],
  ["healthy", 29, null, 0, 1, hold],
  ["healthy", 30, "suspended", 1, 0, suspend],
  ["healthy", 31, "suspended", 1, 0, suspend],
  ["failed", 6, "overdue", 0, 0, null], ["failed", 7, "suspended", 1, 0, suspend],
  ["canceled", 6, "overdue", 0, 0, null], ["canceled", 7, "suspended", 1, 0, suspend],
  ["manual", 6, "overdue", 0, 0, null], ["manual", 7, "suspended", 1, 0, suspend],
  ["trial", 7, null, 0, 0, null], ["suspended", 7, null, 0, 0, null],
] as const)("%s %id after expiry", async (situation, days, email, suspended, held, event) => {
  vi.setSystemTime(+periodEndsAt + days * day + 4 * 3_600_000);
  const tenant = { ...merchant, ...situations[situation] };
  m.findMany.mockImplementation(async ({ where }) => tenant.plan === where.plan?.not ? [] : [tenant]);

  const result = await runCron();
  expect(m.render.mock.calls.map(([args]) => args.kind)).toEqual(email ? [email] : []);
  expect(m.send).toHaveBeenCalledTimes(email ? 1 : 0);
  expect(m.update.mock.calls.map(([args]) => args.data)).toEqual(email
    ? [{ lastReminderSentAt: new Date(), lastReminderKind: email, ...(suspended ? { suspended: true } : {}) }] : []);
  const events = [...m.audit.mock.calls.map(([args]) => args.kind), ...m.createMany.mock.calls.map(([args]) => args.data.kind)];
  expect(events).toEqual(event ? [event] : []);
  expect(result).toMatchObject({ sent: email ? 1 : 0, byKind: email ? { [email]: 1 } : {}, suspended, held });
});

it("counts every hold but stores only one event per merchant and period, including overlapping runs", async () => {
  const recorded = new Map<string, string>();
  m.createMany.mockImplementation(async ({ data, skipDuplicates }) => {
    expect(skipDuplicates).toBe(true);
    expect(data.id).toEqual(expect.any(String));
    if (recorded.has(data.id)) return { count: 0 };
    recorded.set(data.id, data.restaurantId);
    return { count: 1 };
  });
  m.findMany.mockResolvedValue([merchant, { ...merchant, id: "r2" }]);
  vi.setSystemTime(+periodEndsAt + 7 * day);
  const results = await Promise.all([runCron(), runCron()]);
  vi.setSystemTime(+periodEndsAt + 8 * day);
  results.push(await runCron());
  for (const result of results) expect(result).toMatchObject({ held: 2, suspended: 0, sent: 0 });
  expect([...recorded.values()].sort()).toEqual(["r1", "r2"]);

  const nextEnd = new Date("2027-01-06T05:00:00-05:00");
  m.findMany.mockResolvedValue([{ ...merchant, periodEndsAt: nextEnd, billingSubscription: { ...healthy, nextChargeAt: nextEnd } }]);
  vi.setSystemTime(+nextEnd + 7 * day);
  expect(await runCron()).toMatchObject({ held: 1, suspended: 0, sent: 0 });
  expect([...recorded.values()].sort()).toEqual(["r1", "r1", "r2"]);
  expect(m.update).not.toHaveBeenCalled();
  expect(m.send).not.toHaveBeenCalled();
});
