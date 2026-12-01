import { describe, it, expect } from "vitest";
import { deriveMembershipStatus } from "./membership";

const now = new Date("2026-12-01T12:00:00Z");
const day = 86400000;

describe.each([-1, 0, 1, 3, 5, 6, 7])("membership with %i days until expiry", days => {
  const periodEndsAt = new Date(+now + days * day);
  const input = { plan: "pro" as const, suspended: false, periodEndsAt, now };
  const healthy = { status: "active", failedAttempts: 0, canceledAt: null, nextChargeAt: periodEndsAt };
  const cases = [
    ["on time", healthy, true],
    ["before expiry", { ...healthy, nextChargeAt: now }, true],
    ["missing subscription", null, false],
    ["past due", { ...healthy, status: "past_due" }, false],
    ["canceled", { ...healthy, status: "canceled" }, false],
    ["cancel timestamp", { ...healthy, canceledAt: now }, false],
    ["failed attempt", { ...healthy, failedAttempts: 1 }, false],
    ["no charge date", { ...healthy, nextChargeAt: null }, false],
    ["late charge", { ...healthy, nextChargeAt: new Date(+periodEndsAt + 1) }, false],
    ["stale charge", { ...healthy, nextChargeAt: new Date(+now - 1) }, false],
  ] as const;
  it.each(cases)("%s", (_label, billingSubscription, covered) => {
    const expected = days < 0 ? "vencido" : days <= 5 && !covered ? "por_vencer" : "al_dia";
    expect(deriveMembershipStatus({ ...input, billingSubscription })).toBe(expected);
  });
});
