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
  select: { status: true, failedAttempts: true, canceledAt: true, nextChargeAt: true },
} as const;

type BillingHealth = {
  status: string;
  failedAttempts: number;
  canceledAt: Date | null;
  nextChargeAt: Date | null;
};

export function hasScheduledRenewal(
  subscription: BillingHealth | null | undefined,
  periodEndsAt: Date | null,
  now: Date,
): boolean {
  return subscription?.status === "active" &&
    subscription.failedAttempts === 0 &&
    subscription.canceledAt === null &&
    subscription.nextChargeAt !== null &&
    periodEndsAt !== null &&
    subscription.nextChargeAt >= now &&
    subscription.nextChargeAt <= periodEndsAt;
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
  const daysLeft = Math.floor(
    (input.periodEndsAt.getTime() - now.getTime()) / 86400000,
  );
  if (daysLeft < 0) return "vencido";
  if (daysLeft <= 5 && !hasScheduledRenewal(input.billingSubscription, input.periodEndsAt, now)) return "por_vencer";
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
