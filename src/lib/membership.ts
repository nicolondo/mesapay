export type MembershipStatus =
  | "trial"
  | "al_dia"
  | "por_vencer"
  | "vencido"
  | "suspendido";

export const STATUS_LABEL: Record<MembershipStatus, string> = {
  trial: "Prueba",
  al_dia: "Al día",
  por_vencer: "Por vencer",
  vencido: "Vencido",
  suspendido: "Suspendido",
};

export const billingHealthSelection = {
  select: { status: true, failedAttempts: true, canceledAt: true, nextChargeAt: true, kushkiSubscriptionId: true },
} as const;

type BillingHealth = {
  status: string;
  failedAttempts: number;
  canceledAt: Date | null;
  nextChargeAt: Date | null;
  kushkiSubscriptionId: string | null;
};

// Kushki schedules by calendar day. Allow time for the debit and its webhook.
const RENEWAL_GRACE_MS = 48 * 60 * 60 * 1000;
// A date-only debit can be scheduled up to a day before the paid period ends.
const PERIOD_END_DEBIT_WINDOW_MS = 48 * 60 * 60 * 1000;
const UNCONFIRMED_DEBIT_HOLD_MS = 30 * 24 * 60 * 60 * 1000;

function scheduledDebitAt(subscription: BillingHealth | null | undefined) {
  if (subscription?.status !== "active" || subscription.failedAttempts !== 0 ||
      subscription.canceledAt !== null || !subscription.kushkiSubscriptionId?.trim()) return null;
  return subscription.nextChargeAt;
}

function debitInRenewalWindow(chargeAt: Date | null, earliestMs: number, periodEndsAt: Date | null): boolean {
  return chargeAt !== null && periodEndsAt !== null &&
    chargeAt.getTime() >= earliestMs && chargeAt <= periodEndsAt;
}

export function hasScheduledRenewal(
  subscription: BillingHealth | null | undefined,
  periodEndsAt: Date | null,
  now: Date,
): boolean {
  return debitInRenewalWindow(scheduledDebitAt(subscription), now.getTime() - RENEWAL_GRACE_MS, periodEndsAt);
}

// A successful renewal moves nextChargeAt forward in the payment transaction.
export function unconfirmedDebitAt(subscription: BillingHealth | null | undefined, now: Date) {
  const chargeAt = scheduledDebitAt(subscription);
  return chargeAt && chargeAt < now ? chargeAt : null;
}

// Only a debit scheduled in the last 48 hours of this paid period (both ends inclusive)
// can hold its suspension. The cron resumes normal processing on its first run
// at or after periodEndsAt + 30 days, which may be the following morning.
export function shouldHoldForUnconfirmedDebit(
  subscription: BillingHealth | null | undefined,
  periodEndsAt: Date,
  now: Date,
): boolean {
  const endMs = periodEndsAt.getTime();
  const elapsed = now.getTime() - endMs;
  return elapsed >= 0 && elapsed < UNCONFIRMED_DEBIT_HOLD_MS &&
    debitInRenewalWindow(unconfirmedDebitAt(subscription, now), endMs - PERIOD_END_DEBIT_WINDOW_MS, periodEndsAt);
}

export function deriveMembershipStatus(input: {
  plan: "trial" | "basic" | "pro";
  periodEndsAt: Date | null;
  suspended: boolean;
  billingSubscription?: BillingHealth | null;
  now?: Date;
}): MembershipStatus {
  if (input.suspended) return "suspendido";
  if (input.plan === "trial") return "trial";
  const now = input.now ?? new Date();
  if (!input.periodEndsAt) return "vencido";
  if (hasScheduledRenewal(input.billingSubscription, input.periodEndsAt, now)) return "al_dia";
  const daysLeft = Math.floor(
    (input.periodEndsAt.getTime() - now.getTime()) / 86400000,
  );
  if (daysLeft < 0) return "vencido";
  if (daysLeft <= 5) return "por_vencer";
  return "al_dia";
}

/**
 * Extend the membership period by one month from today (or from the
 * existing period-end if it's still in the future — this way consecutive
 * on-time payments stack cleanly).
 */
export function extendOneMonth(current: Date | null, now = new Date()): {
  periodStart: Date;
  periodEnd: Date;
} {
  const base = current && current > now ? current : now;
  const periodStart = base;
  const periodEnd = new Date(base);
  periodEnd.setMonth(periodEnd.getMonth() + 1);
  return { periodStart, periodEnd };
}
