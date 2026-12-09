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
const UNCONFIRMED_DEBIT_HOLD_MS = 30 * 24 * 60 * 60 * 1000;

function scheduledDebitAt(subscription: BillingHealth | null | undefined) {
  if (subscription?.status !== "active" || subscription.failedAttempts !== 0 ||
      subscription.canceledAt !== null || !subscription.kushkiSubscriptionId?.trim()) return null;
  return subscription.nextChargeAt;
}

export function hasScheduledRenewal(
  subscription: BillingHealth | null | undefined,
  periodEndsAt: Date | null,
  now: Date,
): boolean {
  const chargeAt = scheduledDebitAt(subscription);
  return chargeAt !== null && periodEndsAt !== null && chargeAt <= periodEndsAt &&
    now.getTime() <= chargeAt.getTime() + RENEWAL_GRACE_MS;
}

// A successful renewal moves nextChargeAt forward in the payment transaction.
export function unconfirmedDebitAt(subscription: BillingHealth | null | undefined, now: Date) {
  const chargeAt = scheduledDebitAt(subscription);
  return chargeAt && chargeAt < now ? chargeAt : null;
}

// The hold expires exactly 30 days after the paid period ends, even if the cron runs later that day.
export function shouldHoldForUnconfirmedDebit(
  subscription: BillingHealth | null | undefined,
  periodEndsAt: Date,
  now: Date,
): boolean {
  const elapsed = now.getTime() - periodEndsAt.getTime();
  return elapsed >= 0 && elapsed < UNCONFIRMED_DEBIT_HOLD_MS && unconfirmedDebitAt(subscription, now) !== null;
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
