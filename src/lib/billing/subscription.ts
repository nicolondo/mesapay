import { db } from "@/lib/db";
import {
  POSSIBLE_DUPLICATE_WINDOW_MS,
  WEBHOOK_ACTOR,
  debitCycleCovered,
  debitLinkEligible,
  debitPeriodBase,
} from "@/lib/membership";
import { getPlanByTier } from "@/lib/planCatalog";
import type { Plan, Prisma } from "@prisma/client";
import type { TrackingCapture } from "@/lib/walletTracking/contracts";

/**
 * Suma `months` meses a una fecha y devuelve un ISO date (YYYY-MM-DD) en UTC.
 * Clampa el día si el mes destino es más corto (ej. 31 ene + 1 mes = 28/29 feb).
 */
export function addMonthsIso(from: Date, months: number): string {
  const y = from.getUTCFullYear();
  const m = from.getUTCMonth();
  const d = from.getUTCDate();
  const target = new Date(Date.UTC(y, m + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return target.toISOString().slice(0, 10);
}

/**
 * Diferencia prorrateada a cobrar AHORA en un upgrade.
 *   prorated = round((newMonthly - oldMonthly) * daysLeft / daysInPeriod)
 * Devuelve 0 si no es upgrade (newMonthly <= oldMonthly) o si daysLeft <= 0.
 */
export function prorationCents(args: {
  oldMonthlyCents: number;
  newMonthlyCents: number;
  daysLeft: number;
  daysInPeriod: number;
}): number {
  const { oldMonthlyCents, newMonthlyCents, daysLeft, daysInPeriod } = args;
  if (newMonthlyCents <= oldMonthlyCents) return 0;
  if (daysLeft <= 0 || daysInPeriod <= 0) return 0;
  const clampedDays = Math.min(daysLeft, daysInPeriod);
  return Math.round(((newMonthlyCents - oldMonthlyCents) * clampedDays) / daysInPeriod);
}

/** Días enteros entre dos fechas (b - a), mínimo 0. */
export function daysBetween(a: Date, b: Date): number {
  return Math.max(0, Math.floor((b.getTime() - a.getTime()) / 86_400_000));
}

/**
 * Resuelve el precio mensual en centavos del plan dado, usando el
 * precio del PlanConfig en DB (con fallback a defaultPriceCents del catálogo).
 * Si el restaurante ya tiene monthlyPriceCents no-cero, lo usa directamente.
 */
export async function resolvePlanPrice(args: {
  restaurantMonthlyPriceCents: number;
  tier: Plan;
}): Promise<number> {
  if (args.restaurantMonthlyPriceCents > 0) return args.restaurantMonthlyPriceCents;
  const entry = await getPlanByTier(args.tier);
  return entry.defaultPriceCents;
}

export type ApplyInitialChargeArgs = {
  restaurantId: string;
  plan: Plan;
  amountCents: number;
  currency: "COP" | "MXN";
  subscriptionId: string;
  transactionId: string | null;
  card: {
    brand: string | null;
    last4: string | null;
    expMonth: number | null;
    expYear: number | null;
  };
  startDateIso: string; // ISO date YYYY-MM-DD — cuándo empieza a cobrar Kushki
  periodEndsAt: Date;   // cuando vence el período que acabamos de pagar
  actorEmail: string;   // para MembershipPayment.recordedByEmail
  tracking?: TrackingCapture;
};

/**
 * Persiste el resultado de un cobro de activación (kind="initial"):
 *   1. Crea MembershipPayment(kind="initial", method="kushki_card")
 *   2. Actualiza Restaurant(plan, monthlyPriceCents, periodEndsAt, suspended=false)
 *   3. Upserta BillingSubscription(status=active, nextChargeAt=startDate, card meta)
 * Todo en una transacción.
 */
export async function applyInitialCharge(args: ApplyInitialChargeArgs): Promise<void> {
  await db.$transaction(async (tx) => {
    // 1. Registrar el pago
    await tx.membershipPayment.create({
      data: {
        restaurantId: args.restaurantId,
        amountCents: args.amountCents,
        currency: args.currency,
        walletTrackingKey: args.tracking?.trackingKey ?? null,
        walletTrackingMode: args.tracking?.mode ?? null,
        method: "kushki_card",
        kind: "initial",
        providerRef: args.transactionId,
        recordedByEmail: args.actorEmail,
        periodStart: new Date(),
        periodEnd: args.periodEndsAt,
      },
    });

    // 2. Avanzar el plan del restaurante
    await tx.restaurant.update({
      where: { id: args.restaurantId },
      data: {
        plan: args.plan,
        monthlyPriceCents: args.amountCents,
        periodEndsAt: args.periodEndsAt,
        suspended: false,
      },
    });

    // 3. Upsert BillingSubscription
    await tx.billingSubscription.upsert({
      where: { restaurantId: args.restaurantId },
      create: {
        restaurantId: args.restaurantId,
        provider: "kushki",
        kushkiSubscriptionId: args.subscriptionId,
        walletTrackingKey: args.tracking?.trackingKey ?? null,
        walletTrackingMode: args.tracking?.mode ?? null,
        plan: args.plan,
        amountCents: args.amountCents,
        currency: args.currency,
        status: "active",
        cardBrand: args.card.brand,
        cardLast4: args.card.last4,
        cardExpMonth: args.card.expMonth,
        cardExpYear: args.card.expYear,
        nextChargeAt: new Date(args.startDateIso),
      },
      update: {
        kushkiSubscriptionId: args.subscriptionId,
        walletTrackingKey: args.tracking?.trackingKey ?? null,
        walletTrackingMode: args.tracking?.mode ?? null,
        plan: args.plan,
        amountCents: args.amountCents,
        currency: args.currency,
        status: "active",
        cardBrand: args.card.brand,
        cardLast4: args.card.last4,
        cardExpMonth: args.card.expMonth,
        cardExpYear: args.card.expYear,
        nextChargeAt: new Date(args.startDateIso),
        canceledAt: null,
      },
    });
  });
}

/**
 * El asiento común de un cobro recurrente APROBADO: el pago con su ticket, el
 * período del comercio y la suscripción al día. Lo comparten el webhook de
 * Kushki y la confirmación manual del administrador de plataforma
 * (`confirmUnconfirmedDebit`), para que las dos vías dejen exactamente la
 * misma fila: `method = kushki_card`, `kind = recurring` y el ticket en
 * `providerRef` — que es además la llave de la deduplicación.
 *
 * El caller ya debe tener el `Restaurant` bloqueado y haber descartado el
 * ticket repetido dentro de la MISMA transacción.
 */
/**
 * `WEBHOOK_ACTOR` y `POSSIBLE_DUPLICATE_WINDOW_MS` viven en `@/lib/membership`
 * porque el panel los necesita para la señal derivada (`possibleDuplicateDebit`)
 * y ese módulo no toca la base.
 *
 * El webhook NUNCA descarta ni reescribe un cobro: nuestro calendario deriva
 * del de Kushki (un reintento tardío deja `nextChargeAt` en el día del
 * reintento + 1 mes, y esa deriva se HEREDA en los ciclos siguientes), así que
 * no hay forma fiable de distinguir «el mismo cobro con otro número» de «el
 * cobro del mes siguiente». Descartar uno dejaría al comercio cobrado y sin
 * extender, que es peor que un apunte de más.
 *
 * Lo que sí se puede hacer sin arriesgar nada es SEÑALARLO: si el último pago
 * recurrente lo confirmó una persona con otro ticket hace menos de un ciclo,
 * queda una auditoría para que alguien lo mire. Un falso positivo no cambia
 * ningún dato.
 */
export { WEBHOOK_ACTOR };

/** El cobro de la suscripción tal como lo ve el asiento, ya bloqueado. */
type LockedSubscription = {
  amountCents: number;
  currency: string;
  status: string;
  failedAttempts: number;
  canceledAt: Date | null;
  nextChargeAt: Date | null;
  kushkiSubscriptionId: string | null;
  walletTrackingKey: string | null;
  walletTrackingMode: string | null;
};

/**
 * Bloquea la suscripción y la devuelve releída. El `Restaurant` se bloquea
 * SIEMPRE primero (mismo orden en todos los caminos: así dos escrituras del
 * mismo comercio se serializan sin posibilidad de abrazo mortal).
 */
async function lockSubscription(
  tx: Prisma.TransactionClient,
  restaurantId: string,
): Promise<LockedSubscription | null> {
  await tx.$queryRaw`SELECT id FROM "BillingSubscription" WHERE "restaurantId" = ${restaurantId} FOR UPDATE`;
  return tx.billingSubscription.findUnique({
    where: { restaurantId },
    select: {
      amountCents: true, currency: true, status: true, failedAttempts: true,
      canceledAt: true, nextChargeAt: true, kushkiSubscriptionId: true,
      walletTrackingKey: true, walletTrackingMode: true,
    },
  });
}

/**
 * Candado por TICKET. Un número de Kushki identifica UN cobro en toda la
 * plataforma, y `ticketPlaces` mira filas de CUALQUIER comercio: sin este
 * candado, dos escrituras simultáneas del mismo número en fichas distintas
 * pasarían las dos. Se toma SIEMPRE antes del bloqueo de `Restaurant`, en los
 * dos caminos (webhook y confirmación manual), así que no hay inversión.
 */
async function lockTicket(tx: Prisma.TransactionClient, providerRef: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`membership-ticket:${providerRef}`}, 0))`;
}

/**
 * ¿Dónde figura ya este ticket? Todo ticket confirmado termina en EXACTAMENTE
 * una fila `kushki_card`/`recurring` con ese `providerRef`, así que basta con
 * mirar los pagos.
 *
 * Responde las dos preguntas POR SEPARADO, y la del propio comercio primero.
 * Un mismo número puede acabar en dos fichas —alguien lo confirma a mano en B
 * y el webhook firmado lo cobra en A— y ahí «¿de quién es?» no tiene una sola
 * respuesta: preguntarlo así devolvería una cualquiera y un reintento de
 * Kushki para A acabaría cobrándole un segundo mes.
 */
async function ticketPlaces(
  tx: Prisma.TransactionClient,
  providerRef: string,
  restaurantId: string,
): Promise<{ here: boolean; usedElsewhere: boolean; elsewhere: string | null }> {
  const payments = await tx.membershipPayment.findMany({
    where: { providerRef }, select: { restaurantId: true },
  });
  const huellas = payments.map((p) => p.restaurantId);
  // `restaurantId` nulo = la huella es de un comercio ELIMINADO (las dos
  // tablas son `onDelete: SetNull`). El ticket sigue usado: confundirlo con
  // «no hay fila» duplicaría el ingreso de la plataforma.
  const ajenas = huellas.filter((id) => id !== restaurantId);
  return {
    here: huellas.some((id) => id === restaurantId),
    usedElsewhere: ajenas.length > 0,
    elsewhere: ajenas.find((id): id is string => id !== null) ?? null,
  };
}

/**
 * El seguimiento de wallet que la suscripción YA tiene verificado. Es la misma
 * rama temprana de `recurringTrackingContext`, sin preguntarle nada a Kushki:
 * si la suscripción no lo tiene, el asiento queda sin seguimiento (igual que
 * el del webhook en ese caso).
 */
function verifiedTracking(sub: LockedSubscription): TrackingCapture | null {
  if (!sub.walletTrackingKey) return null;
  return sub.walletTrackingMode === "production" || sub.walletTrackingMode === "sandbox"
    ? { trackingKey: sub.walletTrackingKey, mode: sub.walletTrackingMode, currency: sub.currency }
    : null;
}

async function writeRecurringCharge(
  tx: Prisma.TransactionClient,
  args: {
    restaurantId: string;
    amountCents: number;
    currency: string;
    providerRef: string;
    periodStart: Date;
    periodEnd: Date;
    recordedByEmail: string;
    tracking?: TrackingCapture;
    /** El cobro confirmado deja el ciclo de avisos en cero (lo usa el cron). */
    clearReminder?: boolean;
  },
): Promise<string> {
  const payment = await tx.membershipPayment.create({
    data: {
      restaurantId: args.restaurantId,
      amountCents: args.amountCents,
      method: "kushki_card",
      kind: "recurring",
      currency: args.currency,
      walletTrackingKey: args.tracking?.trackingKey ?? null,
      walletTrackingMode: args.tracking?.mode ?? null,
      providerRef: args.providerRef,
      recordedByEmail: args.recordedByEmail,
      periodStart: args.periodStart,
      periodEnd: args.periodEnd,
    },
  });
  await tx.restaurant.update({
    where: { id: args.restaurantId },
    data: {
      periodEndsAt: args.periodEnd,
      suspended: false,
      ...(args.clearReminder ? { lastReminderKind: null, lastReminderSentAt: null } : {}),
    },
  });
  await tx.billingSubscription.update({
    where: { restaurantId: args.restaurantId },
    data: {
      status: "active",
      failedAttempts: 0,
      currentPeriodEnd: args.periodEnd,
      nextChargeAt: args.periodEnd,
    },
  });
  return payment.id;
}

/**
 * Qué hizo el webhook con un cobro recurrente aprobado.
 *   applied   — se registró el pago y el período corrió un mes. Si el ciclo
 *               anterior lo confirmó una persona con otro número hace poco,
 *               `possibleDuplicateOf` lo trae para dejar un aviso; el dato NO
 *               cambia nada.
 *   duplicate — ese ticket ya estaba registrado (como pago o como reclamo de
 *               un ciclo ya cubierto).
 */
export type RecurringChargeOutcome =
  | {
      status: "applied";
      periodEnd: Date;
      /** Ticket de una confirmación manual reciente de ESTE comercio. */
      possibleDuplicateOf?: string;
      confirmedDaysAgo?: number;
      /**
       * El mismo ticket figura ya en OTRA ficha: hay que revisarlo. El id
       * viene null cuando ese comercio se eliminó (la huella sobrevive al
       * comercio: el pago de la mensualidad es ingreso de la plataforma).
       */
      ticketAlsoIn?: string | null;
      ticketFromDeleted?: boolean;
    }
  | { status: "duplicate" };

/**
 * Persiste un COBRO RECURRENTE aprobado (kind="recurring"), notificado por el
 * webhook de Kushki. Avanza el período del comercio un mes y reactiva la
 * suscripción.
 *   1. MembershipPayment(kind="recurring", method="kushki_card")
 *   2. Restaurant.periodEndsAt = nuevo fin de período, suspended=false
 *   3. BillingSubscription: status="active", failedAttempts=0, period/nextCharge
 *
 * El ÚNICO freno es el ticket repetido EN ESTE comercio: un cobro firmado
 * nunca se descarta por nada más. Si el número figura en otra ficha (porque
 * alguien lo confirmó a mano donde no era, o porque ese comercio se eliminó),
 * el cobro se aplica igual y el resultado lo señala para que quede un aviso.
 */
export async function applyRecurringCharge(args: {
  restaurantId: string;
  amountCents: number;
  currency: string;
  providerRef: string | null;
  periodStart: Date;
  periodEnd: Date;
  tracking?: TrackingCapture;
}): Promise<RecurringChargeOutcome> {
  if (!args.providerRef) throw new Error("missing_provider_reference");
  const providerRef = args.providerRef;
  return db.$transaction(async (tx) => {
    // Mismo candado por ticket que la confirmación manual, y lo primero: cierra
    // la ventana «webhook en A / confirmación en B» con el mismo número.
    await lockTicket(tx, providerRef);
    await tx.$queryRaw`SELECT id FROM "Restaurant" WHERE id = ${args.restaurantId} FOR UPDATE`;
    // El webhook viene FIRMADO y resuelve la suscripción, así que es la fuente
    // autoritativa de a quién pertenece el ticket: sólo es repetido cuando ya
    // está en ESTE comercio. Si figura en otro, el cobro se aplica igual (si no,
    // un error de dedo en una confirmación manual dejaría a este comercio
    // cobrado, sin pago y sin extender) y se señala para revisarlo.
    const ticket = await ticketPlaces(tx, providerRef, args.restaurantId);
    if (ticket.here) return { status: "duplicate" } as const;
    const ajeno = ticket.usedElsewhere
      ? { ticketAlsoIn: ticket.elsewhere, ticketFromDeleted: ticket.elsewhere === null }
      : null;
    const now = new Date();
    // El webhook no decide que un cobro sobra: si el ciclo anterior lo
    // confirmó una persona con otro número hace poco, sólo deja el aviso.
    const last = await tx.membershipPayment.findFirst({
      where: { restaurantId: args.restaurantId, kind: "recurring" },
      orderBy: { createdAt: "desc" },
      select: { providerRef: true, recordedByEmail: true, createdAt: true },
    });
    const sospecha =
      last && last.recordedByEmail !== WEBHOOK_ACTOR && last.providerRef !== null &&
      last.providerRef !== providerRef &&
      now.getTime() - last.createdAt.getTime() < POSSIBLE_DUPLICATE_WINDOW_MS
        ? {
            possibleDuplicateOf: last.providerRef,
            confirmedDaysAgo: Math.max(0, Math.floor((now.getTime() - last.createdAt.getTime()) / 86_400_000)),
          }
        : null;
    const restaurant = await tx.restaurant.findUniqueOrThrow({ where: { id: args.restaurantId } });
    const base = restaurant.periodEndsAt && restaurant.periodEndsAt > now ? restaurant.periodEndsAt : now;
    const periodEnd = new Date(addMonthsIso(base, 1));
    await writeRecurringCharge(tx, {
      restaurantId: args.restaurantId,
      amountCents: args.amountCents,
      currency: args.currency,
      providerRef,
      periodStart: args.periodStart,
      periodEnd,
      recordedByEmail: WEBHOOK_ACTOR,
      ...(args.tracking ? { tracking: args.tracking } : {}),
    });
    return { status: "applied", periodEnd, ...(sospecha ?? {}), ...(ajeno ?? {}) } as const;
  });
}

/**
 * Qué pasó al confirmar a mano un débito que Kushki ya cobró. Los rechazos
 * viajan como resultado (no como excepción) para que el endpoint le ponga a
 * cada uno su mensaje: dicen cosas distintas al administrador.
 */
export type ConfirmDebitResult =
  | { status: "duplicate" }
  | { status: "ticket_in_use" }
  | { status: "no_subscription" }
  | { status: "no_unconfirmed_debit" }
  | { status: "invalid_amount" }
  /** Se registró el cobro y el período corrió un mes. */
  | {
      status: "extended";
      paymentId: string;
      periodEnd: Date;
      previousPeriodEnd: Date | null;
      amountCents: number;
      /** Moneda de la suscripción: hay comercios fuera de Colombia. */
      currency: string;
      /** El cobro pendiente que se confirmó (`nextChargeAt`). */
      cycleAt: Date;
    }
  /**
   * El período YA cubría ese ciclo y el administrador dijo que el cobro de
   * Kushki es dinero APARTE: queda su propio pago, sin extender el período.
   */
  | {
      status: "recorded_no_extension";
      paymentId: string;
      periodEnd: Date;
      previousPeriodEnd: Date | null;
      amountCents: number;
      currency: string;
      cycleAt: Date;
    }
  /**
   * El administrador señaló QUÉ pago anotado a mano es este mismo cobro: esa
   * fila se convierte en la verdad (tarjeta, ticket, importe de la
   * suscripción) en vez de crear una segunda.
   */
  | {
      status: "linked";
      paymentId: string;
      periodEnd: Date;
      previousPeriodEnd: Date | null;
      amountCents: number;
      currency: string;
      cycleAt: Date;
      before: { method: string; amountCents: number; note: string | null };
    }
  /** El pago señalado no puede ser este cobro (ajeno, con ticket, de tarjeta o fuera de ventana). */
  | { status: "link_not_eligible" }
  /** El ciclo cambió entre lo que vio la pantalla y lo que hay ahora. */
  | { status: "cycle_changed"; cycleAt: Date };

/**
 * Registra el cobro recurrente que Kushki aprobó pero cuyo webhook nunca
 * llegó. Lo dispara el administrador de plataforma dando fe del ticket: acá
 * NO se le pregunta nada a Kushki.
 *
 * La acción NO acepta fecha ni importe: confirma EL débito pendiente que ya
 * está programado. El ciclo es `nextChargeAt` y el importe el pactado en la
 * suscripción, así que no hay forma de teclear una fecha o un monto que
 * contradiga lo que el procesador cobró.
 *
 * TODO se decide dentro de la transacción, con el `Restaurant` y la
 * `BillingSubscription` bloqueados y releídos: una cancelación o una segunda
 * confirmación que lleguen mientras esperábamos el bloqueo se ven aquí.
 */
/**
 * Pone la suscripción y los avisos al día SIN tocar el período: lo usa el
 * vínculo, donde el pago ya existía y el período no se mueve.
 */
async function syncSubscriptionToPeriod(
  tx: Prisma.TransactionClient,
  restaurantId: string,
  periodEnd: Date,
) {
  await tx.billingSubscription.update({
    where: { restaurantId },
    data: { status: "active", failedAttempts: 0, currentPeriodEnd: periodEnd, nextChargeAt: periodEnd },
  });
  await tx.restaurant.update({
    where: { id: restaurantId },
    data: { lastReminderKind: null, lastReminderSentAt: null },
  });
}

export async function confirmUnconfirmedDebit(args: {
  restaurantId: string;
  providerRef: string;
  recordedByEmail: string;
  /** El ciclo que mostró la pantalla. Si cambió, no se confirma a ciegas. */
  expectedCycleAt?: Date;
  /**
   * «Ese pago anotado a mano ES este cobro». Sólo lo decide una persona: el
   * servidor no puede saber si una transferencia es el mismo dinero o uno
   * aparte, y suponerlo hacía desaparecer débitos reales del ingreso.
   */
  linkPaymentId?: string;
}): Promise<ConfirmDebitResult> {
  return db.$transaction(async (tx) => {
    await lockTicket(tx, args.providerRef);
    await tx.$queryRaw`SELECT id FROM "Restaurant" WHERE id = ${args.restaurantId} FOR UPDATE`;
    // Un ticket de Kushki identifica UN cobro: si ya está en otro comercio,
    // alguien se equivocó de ficha y no puede quedar contado dos veces.
    const ticket = await ticketPlaces(tx, args.providerRef, args.restaurantId);
    if (ticket.here) return { status: "duplicate" } as const;
    if (ticket.usedElsewhere) return { status: "ticket_in_use" } as const;

    const subscription = await lockSubscription(tx, args.restaurantId);
    if (!subscription?.kushkiSubscriptionId?.trim()) return { status: "no_subscription" } as const;
    // Las mismas condiciones que encienden la alerta del panel, revalidadas
    // acá: la comprobación del endpoint sólo sirve para el mensaje.
    const cycleAt = subscription.nextChargeAt;
    if (
      subscription.status !== "active" ||
      subscription.canceledAt !== null ||
      subscription.failedAttempts !== 0 ||
      cycleAt === null ||
      cycleAt >= new Date()
    ) {
      return { status: "no_unconfirmed_debit" } as const;
    }
    // Dos fichas abiertas con DOS ciclos vencidos veían el mismo y mandaban
    // dos números para un solo cobro. La pantalla manda el ciclo que mostró.
    if (args.expectedCycleAt && args.expectedCycleAt.getTime() !== cycleAt.getTime()) {
      return { status: "cycle_changed", cycleAt } as const;
    }
    if (!Number.isInteger(subscription.amountCents) || subscription.amountCents <= 0) {
      return { status: "invalid_amount" } as const;
    }

    const restaurant = await tx.restaurant.findUniqueOrThrow({ where: { id: args.restaurantId } });
    const previousPeriodEnd = restaurant.periodEndsAt;
    const tracking = verifiedTracking(subscription);
    const covered = debitCycleCovered(previousPeriodEnd, cycleAt, new Date());

    // (a) El administrador señaló la fila que YA anotó para este mismo cobro:
    // se convierte en la verdad en vez de crear una segunda.
    if (args.linkPaymentId) {
      const candidate = await tx.membershipPayment.findFirst({
        // Del comercio y nada más: lo demás lo decide la MISMA regla que usa
        // la pantalla para listar candidatos.
        where: { id: args.linkPaymentId, restaurantId: args.restaurantId },
        include: { commissionEntry: { select: { id: true } } },
      });
      if (
        !candidate ||
        !debitLinkEligible(
          { ...candidate, hasCommission: candidate.commissionEntry !== null },
          { covered, cycleAt, subscriptionAmountCents: subscription.amountCents },
        )
      ) {
        return { status: "link_not_eligible" } as const;
      }
      const updated = await tx.membershipPayment.updateMany({
        // `updateMany` con las MISMAS condiciones: dos vínculos a la vez sobre
        // la misma fila no pueden escribir los dos.
        where: { id: candidate.id, providerRef: null, method: { in: ["manual_cash", "manual_transfer"] } },
        data: {
          method: "kushki_card",
          kind: "recurring",
          amountCents: subscription.amountCents,
          currency: subscription.currency,
          providerRef: args.providerRef,
          walletTrackingKey: tracking?.trackingKey ?? null,
          walletTrackingMode: tracking?.mode ?? null,
        },
      });
      if (!updated.count) return { status: "link_not_eligible" } as const;
      await syncSubscriptionToPeriod(tx, args.restaurantId, previousPeriodEnd ?? cycleAt);
      return {
        status: "linked" as const,
        paymentId: candidate.id,
        periodEnd: previousPeriodEnd ?? cycleAt,
        previousPeriodEnd,
        amountCents: subscription.amountCents,
        currency: subscription.currency,
        cycleAt,
        before: { method: candidate.method, amountCents: candidate.amountCents, note: candidate.note },
      };
    }

    // (b) Ciclo ya cubierto y el administrador NO señaló ninguna fila: el
    // cobro es dinero aparte. Queda su pago, sin extender el período.
    if (covered) {
      const periodEnd = previousPeriodEnd!;
      const paymentId = await writeRecurringCharge(tx, {
        restaurantId: args.restaurantId,
        amountCents: subscription.amountCents,
        currency: subscription.currency,
        providerRef: args.providerRef,
        periodStart: periodEnd,
        periodEnd,
        recordedByEmail: args.recordedByEmail,
        clearReminder: true,
        ...(tracking ? { tracking } : {}),
      });
      return {
        status: "recorded_no_extension" as const,
        paymentId,
        periodEnd,
        previousPeriodEnd,
        amountCents: subscription.amountCents,
        currency: subscription.currency,
        cycleAt,
      };
    }

    const periodStart = debitPeriodBase(previousPeriodEnd, cycleAt);
    const periodEnd = new Date(addMonthsIso(periodStart, 1));
    const paymentId = await writeRecurringCharge(tx, {
      restaurantId: args.restaurantId,
      amountCents: subscription.amountCents,
      currency: subscription.currency,
      providerRef: args.providerRef,
      periodStart,
      periodEnd,
      recordedByEmail: args.recordedByEmail,
      clearReminder: true,
      ...(tracking ? { tracking } : {}),
    });
    return {
      status: "extended" as const,
      paymentId,
      periodEnd,
      previousPeriodEnd,
      amountCents: subscription.amountCents,
      currency: subscription.currency,
      cycleAt,
    };
  });
}

/**
 * Marca un cobro recurrente FALLIDO. NO avanza el período: deja que el cron de
 * vencimiento existente suspenda el comercio cuando `periodEndsAt` venza. Solo
 * actualiza el estado de la suscripción para visibilidad/dunning.
 */
export async function markRecurringChargeFailed(
  restaurantId: string,
  eventKey: string,
): Promise<boolean> {
  return db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "Restaurant" WHERE id = ${restaurantId} FOR UPDATE`;
    const claim = await tx.kushkiWebhookEvent.createMany({ data: [{
      eventId: `subscription:failed:${restaurantId}:${eventKey}`,
      type: "subscription.charge.failed", restaurantId, payload: {}, processedAt: new Date(),
    }], skipDuplicates: true });
    if (!claim.count) return false;
    await tx.billingSubscription.update({
      where: { restaurantId }, data: { status: "past_due", failedAttempts: { increment: 1 } },
    });
    return true;
  });
}

/**
 * Persiste activación sin cobro inmediato (startDate futuro = periodEndsAt).
 * Solo crea/actualiza BillingSubscription; no crea MembershipPayment ni
 * toca el Restaurant (el período ya está vigente).
 */
export async function applySubscriptionWithoutCharge(args: {
  restaurantId: string;
  plan: Plan;
  amountCents: number;
  currency: "COP" | "MXN";
  subscriptionId: string;
  card: ApplyInitialChargeArgs["card"];
  nextChargeAt: Date;
  tracking?: TrackingCapture;
}): Promise<void> {
  await db.billingSubscription.upsert({
    where: { restaurantId: args.restaurantId },
    create: {
      restaurantId: args.restaurantId,
      provider: "kushki",
      kushkiSubscriptionId: args.subscriptionId,
      walletTrackingKey: args.tracking?.trackingKey ?? null,
      walletTrackingMode: args.tracking?.mode ?? null,
      plan: args.plan,
      amountCents: args.amountCents,
      currency: args.currency,
      status: "active",
      cardBrand: args.card.brand,
      cardLast4: args.card.last4,
      cardExpMonth: args.card.expMonth,
      cardExpYear: args.card.expYear,
      nextChargeAt: args.nextChargeAt,
    },
    update: {
      kushkiSubscriptionId: args.subscriptionId,
      walletTrackingKey: args.tracking?.trackingKey ?? null,
      walletTrackingMode: args.tracking?.mode ?? null,
      plan: args.plan,
      amountCents: args.amountCents,
      currency: args.currency,
      status: "active",
      cardBrand: args.card.brand,
      cardLast4: args.card.last4,
      cardExpMonth: args.card.expMonth,
      cardExpYear: args.card.expYear,
      nextChargeAt: args.nextChargeAt,
      canceledAt: null,
    },
  });
}
