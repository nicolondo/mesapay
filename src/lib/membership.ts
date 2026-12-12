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

/**
 * ¿El período pagado ya cubre ESTE ciclo de cobro?
 *
 * Pura y compartida: la usan la confirmación manual (para no registrar dos
 * veces el mismo dinero) y la pantalla (para que el texto diga lo que va a
 * pasar). No basta con `periodEndsAt > cycleAt`: el cobro es una fecha de
 * CALENDARIO a medianoche UTC —`activate` lo deja así— y el período casi
 * siempre tiene hora, de modo que el mismo día daría «cubierto» y el comercio
 * se quedaría vencido y sin pago. Hacen falta las dos cosas:
 *
 *   - el período sigue vigente (si ya venció, no cubre nada), y
 *   - pasa del ciclo por más de la ventana del débito (48 h), que es lo que
 *     separa «otro pago cubrió este mes» de «es el mismo día».
 */
export function debitCycleCovered(
  periodEndsAt: Date | null,
  cycleAt: Date,
  now: Date,
): boolean {
  return periodEndsAt !== null && periodEndsAt > now &&
    periodEndsAt.getTime() > cycleAt.getTime() + PERIOD_END_DEBIT_WINDOW_MS;
}

/**
 * Desde dónde corre el mes nuevo cuando el ciclo NO está cubierto: el final
 * del período o el ciclo, lo que vaya más adelante. Con un `periodEndsAt`
 * anterior al ciclo (o nulo) manda el ciclo, así `nextChargeAt` nunca
 * retrocede.
 */
export function debitPeriodBase(periodEndsAt: Date | null, cycleAt: Date): Date {
  return periodEndsAt !== null && periodEndsAt > cycleAt ? periodEndsAt : cycleAt;
}

/** Cuánto antes del ciclo puede haberse anotado a mano el mismo cobro. */
export const LINK_WINDOW_MS = 48 * 60 * 60 * 1000;

/** Lo que hace falta de un pago para saber si puede SER el cobro del ticket. */
export type DebitLinkCandidate = {
  method: string;
  providerRef: string | null;
  createdAt: Date;
  amountCents: number;
  /** Ya tiene comisión de comercial calculada sobre su importe. */
  hasCommission: boolean;
};

/**
 * ¿Esa fila anotada a mano puede convertirse en el cobro del ticket?
 *
 * La misma regla la usan el servidor y la lista de candidatos del panel: la
 * pantalla no debe ofrecer un pago que el servidor va a rechazar.
 *
 * - Sólo en modo CUBIERTO. Con el ciclo sin cubrir, vincular no crearía el mes
 *   nuevo: el comercio quedaría vencido, con `nextChargeAt` en el pasado y la
 *   alerta encendida. Ahí lo que corresponde es confirmar y extender.
 * - Sólo una fila manual sin ticket y de la ventana del cobro.
 * - Y sólo si no rompe una comisión: vincular reescribe el importe con el de
 *   la suscripción, así que una comisión ya calculada sobre otro número
 *   quedaría apuntando a una base que dejó de existir. Si los importes
 *   coinciden, la base no cambia y la comisión sigue valiendo. Si no coinciden,
 *   el administrador tiene «Es un cobro aparte».
 */
export function debitLinkEligible(
  payment: DebitLinkCandidate,
  ctx: { covered: boolean; cycleAt: Date; subscriptionAmountCents: number },
): boolean {
  if (!ctx.covered) return false;
  if (payment.method !== "manual_cash" && payment.method !== "manual_transfer") return false;
  if (payment.providerRef !== null) return false;
  if (payment.createdAt.getTime() < ctx.cycleAt.getTime() - LINK_WINDOW_MS) return false;
  if (payment.hasCommission && payment.amountCents !== ctx.subscriptionAmountCents) return false;
  return true;
}

/** Quién firma el asiento cuando lo escribe el webhook y no una persona. */
export const WEBHOOK_ACTOR = "kushki-webhook";

/**
 * Cuánto tiempo después de una confirmación manual seguimos considerando que
 * otro cobro recurrente puede ser EL MISMO con otro número de ticket.
 *
 * Menos de un ciclo: dos cobros recurrentes del mismo comercio separados por
 * menos de 25 días no pueden ser dos mensualidades.
 */
export const POSSIBLE_DUPLICATE_WINDOW_MS = 25 * 24 * 60 * 60 * 1000;

/** Lo mínimo de un pago para juzgar si dos cobros recurrentes se solapan. */
export type RecurringChargeRow = {
  method: string;
  kind: string;
  providerRef: string | null;
  recordedByEmail: string;
  createdAt: Date;
};

/** El par sospechoso, con el ticket de cada lado. */
export type PossibleDuplicateDebit = {
  /** Ticket que confirmó una persona desde el panel. */
  confirmedRef: string;
  /** Ticket que trajo el webhook de Kushki. */
  webhookRef: string;
  /** Días enteros entre los dos apuntes. */
  daysApart: number;
};

/**
 * Señal DERIVADA de los pagos del comercio: ¿hay un cobro recurrente que
 * confirmó una persona y otro que trajo el webhook, con tickets distintos y
 * separados por menos de un ciclo?
 *
 * No depende de que la auditoría del webhook se haya escrito (ese insert puede
 * fallar), así que el aviso del panel sobrevive a ese fallo. Al ser derivada
 * desaparece sola cuando alguien corrige los apuntes, y un falso positivo no
 * cambia ningún dato: sólo pide que alguien lo mire.
 *
 * Si hay varios pares sospechosos devuelve el más reciente.
 */
export function possibleDuplicateDebit(
  payments: readonly RecurringChargeRow[],
): PossibleDuplicateDebit | null {
  const cobros = payments.filter(
    (p): p is RecurringChargeRow & { providerRef: string } =>
      p.method === "kushki_card" && p.kind === "recurring" && p.providerRef !== null,
  );
  const confirmados = cobros.filter((p) => p.recordedByEmail !== WEBHOOK_ACTOR);
  const delWebhook = cobros.filter((p) => p.recordedByEmail === WEBHOOK_ACTOR);

  let peor: (PossibleDuplicateDebit & { at: number }) | null = null;
  for (const confirmado of confirmados) {
    for (const automatico of delWebhook) {
      if (confirmado.providerRef === automatico.providerRef) continue;
      const diff = Math.abs(confirmado.createdAt.getTime() - automatico.createdAt.getTime());
      if (diff >= POSSIBLE_DUPLICATE_WINDOW_MS) continue;
      const at = Math.max(confirmado.createdAt.getTime(), automatico.createdAt.getTime());
      if (peor && peor.at >= at) continue;
      peor = {
        at,
        confirmedRef: confirmado.providerRef,
        webhookRef: automatico.providerRef,
        daysApart: Math.floor(diff / 86_400_000),
      };
    }
  }
  if (!peor) return null;
  const { confirmedRef, webhookRef, daysApart } = peor;
  return { confirmedRef, webhookRef, daysApart };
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
