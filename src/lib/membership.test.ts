import { describe, it, expect } from "vitest";
import { deriveMembershipStatus, unconfirmedDebitAt } from "./membership";

const now = new Date("2026-12-01T12:00:00Z");
const day = 86400000;

describe.each([-1, 0, 1, 3, 5, 6, 7])("membership with %i days until expiry", days => {
  const periodEndsAt = new Date(+now + days * day);
  const input = { plan: "pro" as const, suspended: false, periodEndsAt, now };
  const healthy = { status: "active", kushkiSubscriptionId: "sub", failedAttempts: 0, canceledAt: null, nextChargeAt: periodEndsAt };
  const cases = [
    ["on time", healthy, true],
    ["before expiry", { ...healthy, nextChargeAt: new Date(+periodEndsAt - 3600000) }, true],
    ["missing provider id", { ...healthy, kushkiSubscriptionId: null }, false],
    ["missing subscription", null, false],
    ["past due", { ...healthy, status: "past_due" }, false],
    ["canceled", { ...healthy, status: "canceled" }, false],
    ["cancel timestamp", { ...healthy, canceledAt: now }, false],
    ["failed attempt", { ...healthy, failedAttempts: 1 }, false],
    ["no charge date", { ...healthy, nextChargeAt: null }, false],
    ["late charge", { ...healthy, nextChargeAt: new Date(+periodEndsAt + 1) }, false],
    ["stale charge", { ...healthy, nextChargeAt: new Date(+now - 2 * day - 1) }, false],
  ] as const;
  it.each(cases)("%s", (_label, billingSubscription, covered) => {
    const expected = covered ? "al_dia" : days < 0 ? "vencido" : days <= 5 ? "por_vencer" : "al_dia";
    expect(deriveMembershipStatus({ ...input, billingSubscription })).toBe(expected);
  });
});

describe("Son & Melona’s renewal at midnight UTC on 6 December", () => {
  const periodEndsAt = new Date("2026-12-06T00:00:00Z");
  const subscription = { status: "active", kushkiSubscriptionId: "sub", canceledAt: null, failedAttempts: 0, nextChargeAt: periodEndsAt };
  const tenant = { plan: "pro" as const, suspended: false, periodEndsAt, billingSubscription: subscription };
  it.each([
    ["2026-12-06T10:30:00Z", "al_dia"], ["2026-12-06T23:59:00Z", "al_dia"],
    ["2026-12-07T23:00:00Z", "al_dia"], ["2026-12-08T00:00:00Z", "al_dia"],
    ["2026-12-08T00:00:00.001Z", "vencido"], ["2026-12-08T01:00:00Z", "vencido"],
  ])("at %s the operator sees %s and the admin sees the expected charge", (timestamp, status) => {
    const now = new Date(timestamp);
    expect(deriveMembershipStatus({ ...tenant, now })).toBe(status);
    expect(unconfirmedDebitAt(subscription, now)).toEqual(periodEndsAt);
    expect(deriveMembershipStatus({ ...tenant, now, suspended: true })).toBe("suspendido");
  });
  it("clears the admin alert when a webhook records payment or failure", () => {
    const now = new Date("2026-12-06T10:30:00Z");
    expect(unconfirmedDebitAt({ ...subscription, nextChargeAt: new Date("2027-01-06") }, now)).toBeNull();
    expect(unconfirmedDebitAt({ ...subscription, status: "past_due" }, now)).toBeNull();
  });
});
