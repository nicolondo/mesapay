import { requestTime } from "@/lib/requestTime";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { cookies } from "next/headers";
import { getLocale, getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import { db } from "@/lib/db";
import { auth } from "@/auth";
import { fmtBogotaDateTime } from "@/lib/bogota";
import { fmtCOP, formatDate, formatMoney } from "@/lib/format";
import { IMPERSONATE_COOKIE } from "@/lib/activeRestaurant";
import {
  billingHealthSelection,
  debitCycleCovered,
  deriveMembershipStatus,
  possibleDuplicateDebit,
  sharedDebitTickets,
  unconfirmedDebitAt,
  type MembershipStatus,
} from "@/lib/membership";
import { getPlanCatalog } from "@/lib/planCatalog";
import {
  ConfirmDebitForm,
  PickupSchedulePanel,
  PickupToggle,
  PlanEditor,
  RecordPaymentForm,
  ServiceModePicker,
  SuspendButton,
} from "./BillingPanel";
import { UnconfirmedDebitBadge } from "../../UnconfirmedDebitBadge";
import { UsersPanel } from "./UsersPanel";
import { RestaurantNameEditor } from "./RestaurantNameEditor";
import { RestaurantCountryEditor } from "./RestaurantCountryEditor";
import { getEnabledCountries, getCurrencyForCountry } from "@/lib/billing/countries";
import { PaymentMethodsPanel } from "./PaymentMethodsPanel";
import { ModulesPanel } from "./ModulesPanel";
import { DianRecoveryPanel } from "./DianRecoveryPanel";
import { resolveEnabledModules } from "@/lib/modules";
import { GroupAssignPanel } from "./GroupAssignPanel";
import { resolveEnabledPaymentMethods } from "@/lib/paymentMethods";
import { AdminAiConfig } from "./AdminAiConfig";
import { AdminSalesRep } from "./AdminSalesRep";
import { DangerZonePanel } from "./DangerZonePanel";
import { DeleteRestaurantPanel } from "./DeleteRestaurantPanel";
import { CashBox } from "@/components/CashBox";
import { buildCashSnapshot } from "@/lib/cashBox";
import { resolveShiftPolicy } from "@/lib/staffPolicies";

export const dynamic = "force-dynamic";


export default async function RestaurantDetail({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const t = await getTranslations("opAdmin");
  const locale = (await getLocale()) as Locale;
  const METHOD_LABEL: Record<string, string> = {
    manual_cash: t("methodCash"),
    manual_transfer: t("methodTransfer"),
    wompi: t("methodWompi"),
    kushki_card: t("methodKushkiCard"),
  };
  const [rest, operators, counts, lastOrder, firstOrder, payments, planCatalog, allGroups, currentLegalEntity, comerciales, platformConfig] =
    await Promise.all([
      db.restaurant.findUnique({ where: { id }, include: { billingSubscription: {
        // `billingHealthSelection` + el importe pactado, que prellena
        // «Confirmar débito automático».
        select: { ...billingHealthSelection.select, amountCents: true, currency: true },
      } } }),
      db.user.findMany({
        where: {
          restaurantId: id,
          role: { in: ["operator", "terminal", "mesero", "kitchen", "bar", "comercial"] },
        },
        select: {
          id: true,
          email: true,
          name: true,
          role: true,
          createdAt: true,
        },
        orderBy: { createdAt: "asc" },
      }),
      db.restaurant.findUnique({
        where: { id },
        select: {
          _count: {
            select: { tables: true, menuItems: true, orders: true, categories: true },
          },
        },
      }),
      db.order.findFirst({
        where: { restaurantId: id },
        orderBy: { createdAt: "desc" },
        select: { createdAt: true, status: true, totalCents: true },
      }),
      db.order.findFirst({
        where: { restaurantId: id },
        orderBy: { createdAt: "asc" },
        select: { createdAt: true },
      }),
      db.membershipPayment.findMany({
        where: { restaurantId: id },
        orderBy: { createdAt: "desc" },
        take: 12,
      }),
      getPlanCatalog(),
      // Todos los grupos para el dropdown del GroupAssignPanel.
      // Es una lista chica (decenas como mucho) y la cacheamos
      // implícitamente porque el page es force-dynamic.
      db.group.findMany({
        orderBy: { name: "asc" },
        select: { id: true, name: true, slug: true },
      }),
      // Resolvemos el legalEntity actual (si tiene) por separado
      // porque depende del rest cargado. Necesario para avisar al
      // admin que un cambio de grupo desvinculará la razón social.
      (async () => {
        const r = await db.restaurant.findUnique({
          where: { id },
          select: { legalEntityId: true },
        });
        if (!r?.legalEntityId) return null;
        return db.legalEntity.findUnique({
          where: { id: r.legalEntityId },
          select: { name: true },
        });
      })(),
      // List of users with role=comercial for the sales rep selector.
      db.user.findMany({
        where: { role: "comercial" },
        select: { id: true, name: true, email: true, commissionBps: true },
        orderBy: { name: "asc" },
      }),
      // Platform default commission bps.
      db.platformConfig.findUnique({
        where: { id: "singleton" },
        select: { salesCommissionBps: true },
      }),
    ]);

  if (!rest) notFound();

  // País + moneda derivada para el editor de país del header.
  const [enabledCountries, restCurrency] = await Promise.all([
    getEnabledCountries(),
    getCurrencyForCountry(rest.country),
  ]);

  // Snapshot inicial de caja (el CashBox refresca en vivo por SSE).
  const cashSnap = await buildCashSnapshot(
    rest.id,
    resolveShiftPolicy(rest.shiftPolicy),
  );

  // Label del plan actual sale del catálogo editable (fallback al
  // tier crudo si por alguna razón no está en el catálogo).
  const currentPlanLabel =
    planCatalog.find((p) => p.tier === rest.plan)?.name ?? rest.plan;

  const paidCount = await db.order.count({
    where: { restaurantId: id, status: "paid" },
  });

  const status = deriveMembershipStatus(rest);
  // La misma señal que la alerta del listado: un cobro programado en el
  // pasado con la suscripción sana = Kushki cobró y no nos avisó.
  const unconfirmedAt = unconfirmedDebitAt(rest.billingSubscription, new Date(await requestTime()));
  // Hay comercios fuera de Colombia: el importe se muestra en la moneda de la
  // suscripción, no en pesos por defecto.
  const subscriptionAmountCents = rest.billingSubscription?.amountCents ?? rest.monthlyPriceCents;
  const subscriptionCurrency = rest.billingSubscription?.currency ?? restCurrency;
  const cicloCubierto = unconfirmedAt !== null &&
    debitCycleCovered(rest.periodEndsAt, unconfirmedAt, new Date(await requestTime()));

  // Señales DERIVADAS de los pagos: no dependen de que la auditoría del
  // webhook se haya escrito (ese insert puede fallar). Y NO se calculan sobre
  // las 12 filas del historial: llevan su propia consulta, porque el par
  // sospechoso puede quedar fuera de esa página.
  const cobrosDelComercio = await db.membershipPayment.findMany({
    where: { restaurantId: id, method: "kushki_card", kind: "recurring" },
    orderBy: { createdAt: "desc" },
    select: { method: true, kind: true, providerRef: true, recordedByEmail: true, createdAt: true },
  });
  const refsDelComercio = cobrosDelComercio
    .map((pay) => pay.providerRef)
    .filter((ref): ref is string => ref !== null);
  // El MISMO ticket en otro comercio (o en uno ya eliminado, con el comercio
  // en null): un número de Kushki es UN cobro, así que uno de los dos sobra.
  const refsEnOtroComercio = refsDelComercio.length
    ? (await db.membershipPayment.findMany({
        where: { providerRef: { in: refsDelComercio }, NOT: { restaurantId: id } },
        select: { providerRef: true },
      }))
        .map((pay) => pay.providerRef)
        .filter((ref): ref is string => ref !== null)
    : [];
  const posibleDuplicado = possibleDuplicateDebit(cobrosDelComercio);
  const ticketsCompartidos = sharedDebitTickets(cobrosDelComercio, refsEnOtroComercio);

  async function impersonate() {
    "use server";
    const session = await auth();
    if (!session?.user || session.user.role !== "platform_admin") {
      redirect("/admin");
    }
    const jar = await cookies();
    jar.set(IMPERSONATE_COOKIE, id, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60 * 4,
    });
    redirect("/operator");
  }

  return (
    <div className="mp-page mp-page--narrow">
      <Link
        href="/admin/restaurants"
        className="font-mono text-[10px] tracking-wider uppercase text-op-muted hover:text-op-text"
      >
        {t("detailBack")}
      </Link>

      {/* Móvil: cabecera apilada (nombre + país arriba, botón "Entrar como
          operador" debajo a todo el ancho). Al lado del botón el nombre a
          3xl quedaba en ~170 px y se partía en 2-3 líneas. */}
      <div className="flex flex-col gap-4 mt-4 mb-6 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
        <div className="min-w-0 flex-1">
          <RestaurantNameEditor
            restaurantId={rest.id}
            initialName={rest.name}
          />
          <div className="font-mono text-xs text-op-muted mt-1">/{rest.slug}</div>
          <div className="font-mono text-[11px] text-op-muted mt-1">
            {t("detailCreatedAt", { date: fmtBogotaDateTime(rest.createdAt).date })}
          </div>
          <RestaurantCountryEditor
            restaurantId={rest.id}
            initialCountry={rest.country}
            initialCountryName={rest.countryName}
            currency={restCurrency}
            options={enabledCountries}
          />
        </div>
        <form action={impersonate} className="sm:shrink-0">
          <button
            type="submit"
            className="h-10 px-4 rounded-xl bg-ink text-bone text-sm font-medium w-full sm:w-auto"
          >
            {t("enterAsOperator")}
          </button>
        </form>
      </div>

      {/* 5 tarjetas en 2 columnas dejan una huérfana: la última ocupa las
          dos columnas en móvil para que la grilla cierre pareja. */}
      <div className="grid grid-cols-2 xl:grid-cols-5 gap-3 mb-6 [&>*:last-child]:col-span-2 xl:[&>*:last-child]:col-span-1">
        <Stat label={t("colOperators")} value={operators.length} />
        <Stat label={t("statCategories")} value={counts?._count.categories ?? 0} />
        <Stat label={t("statDishes")} value={counts?._count.menuItems ?? 0} />
        <Stat label={t("colTables")} value={counts?._count.tables ?? 0} />
        <Stat label={t("colOrders")} value={counts?._count.orders ?? 0} />
      </div>

      <div className="rounded-2xl border border-op-border bg-op-surface mb-4 overflow-hidden">
        {/* Section 1 — plan + estado del periodo */}
        <div className="p-5">
          {/* Plan + precio a la izquierda, pastilla de estado + Suspender a
              la derecha. Sin gap ni wrap, en 390 px el título a 2xl y los
              dos controles competían por el ancho; ahora se apilan. */}
          <div className="flex flex-col gap-3 mb-5 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
            <div className="min-w-0">
              <div className="font-mono text-[10px] tracking-[0.14em] uppercase text-op-muted">
                {t("planAndBilling")}
              </div>
              <div className="font-display text-2xl mt-1">
                {currentPlanLabel}{" "}
                <span className="text-op-muted text-base font-sans">
                  <span aria-hidden>{"·"}</span>{" "}
                  {rest.monthlyPriceCents > 0
                    ? t("perMonth", { price: fmtCOP(rest.monthlyPriceCents) })
                    : t("noCost")}
                </span>
              </div>
            </div>
            <div className="flex items-center gap-2 flex-wrap sm:shrink-0">
              <StatusPill status={status} t={t} />
              <SuspendButton restaurantId={id} suspended={rest.suspended} />
            </div>
          </div>

          <PlanEditor
            restaurantId={id}
            plan={rest.plan}
            monthlyPriceCents={rest.monthlyPriceCents}
            // Pasamos el catálogo editable para que el selector
            // refleje nombres + precios sugeridos actualizados sin
            // tener que duplicar la lista en cliente.
            planOptions={planCatalog
              // Mostramos el plan actual aunque esté marcado
              // invisible, para no romper la edición de comercios
              // legacy que quedaron en un plan deprecated.
              .filter((p) => p.visible || p.tier === rest.plan)
              .map((p) => ({
                value: p.tier,
                label: p.name,
                suggestedPriceCents: p.defaultPriceCents,
              }))}
          />

          <div className="mt-5 grid grid-cols-2 gap-3">
            <MiniStat
              label={t("expires")}
              value={
                rest.periodEndsAt
                  ? fmtBogotaDateTime(rest.periodEndsAt).date
                  : "—"
              }
            />
            <MiniStat
              label={t("daysLeft")}
              value={
                rest.periodEndsAt ? <DaysLeft now={await requestTime()} date={rest.periodEndsAt} status={status} t={t} /> : "—"
              }
            />
          </div>
        </div>

        {/* Section 2 — registrar pago manual */}
        <div className="p-5 border-t border-op-border bg-op-bg/30">
          <div className="font-mono text-[10px] tracking-[0.14em] uppercase text-op-muted mb-3">
            {t("recordManualPayment")}
          </div>
          <RecordPaymentForm
            restaurantId={id}
            suggestedAmountCents={rest.monthlyPriceCents}
          />
        </div>

        {/* Section 2b — el débito que Kushki ya cobró pero cuyo webhook no
            llegó. Va junto al pago manual y sólo cuando hay algo pendiente. */}
        {unconfirmedAt && (
          <div className="p-5 border-t border-op-border bg-op-bg/30">
            <div className="flex flex-wrap items-center gap-2 mb-3">
              <div className="font-mono text-[10px] tracking-[0.14em] uppercase text-op-muted">
                {t("confirmDebitSection")}
              </div>
              <UnconfirmedDebitBadge date={unconfirmedAt} />
            </div>
            <ConfirmDebitForm
              // Una `key` por ciclo: si tras confirmar queda OTRO ciclo
              // pendiente, el formulario vuelve limpio en vez de quedarse con
              // el mensaje y el ticket del anterior.
              key={unconfirmedAt.toISOString()}
              restaurantId={id}
              // El cobro es una fecha de CALENDARIO a medianoche UTC: leerla
              // en Bogotá la correría un día hacia atrás.
              dueAtLabel={formatDate(unconfirmedAt, { locale, timeZone: "UTC", dateStyle: "medium", timeStyle: undefined })}
              amountLabel={formatMoney(subscriptionAmountCents, { currency: subscriptionCurrency, locale })}
              // Con el período ya cubierto no hay nada que confirmar aquí: el
              // formulario no se muestra, sólo el texto que lo explica. La
              // MISMA regla que usa el servidor.
              covered={cicloCubierto}
              coveredUntilLabel={rest.periodEndsAt
                ? formatDate(rest.periodEndsAt, { locale, dateStyle: "medium", timeStyle: undefined })
                : ""}
              // El ciclo que ESTA pantalla mostró: el servidor lo compara bajo
              // bloqueo, así que dos fichas abiertas con ciclos distintos no
              // pueden confirmar dos números para un solo cobro.
              cycleAtIso={unconfirmedAt.toISOString()}
            />
          </div>
        )}

        {/* Section 3 — historial */}
        <div className="p-5 border-t border-op-border">
          <div className="font-mono text-[10px] tracking-[0.14em] uppercase text-op-muted mb-3">
            {t("history", { count: payments.length })}
          </div>
          {(posibleDuplicado || ticketsCompartidos.length > 0) && (
            <div className="mb-3 rounded border border-[#C98A2E]/50 bg-[#C98A2E]/15 p-3 text-xs text-[#7F5A1F]">
              <div className="font-medium">{t("possibleDuplicateDebitTitle")}</div>
              {posibleDuplicado && (
                <p className="mt-1">
                  {t("possibleDuplicateDebitBody", {
                    confirmed: posibleDuplicado.confirmedRef,
                    webhook: posibleDuplicado.webhookRef,
                    days: posibleDuplicado.daysApart,
                  })}
                </p>
              )}
              {ticketsCompartidos.length > 0 && (
                <p className="mt-1">
                  {t("sharedDebitTicketsBody", { tickets: ticketsCompartidos.join(", ") })}
                </p>
              )}
            </div>
          )}
          {payments.length === 0 ? (
            <div className="text-sm text-op-muted">{t("noPaymentsRecorded")}</div>
          ) : (
            <ul className="divide-y divide-op-border">
              {payments.map((p) => (
                <li
                  key={p.id}
                  className="py-3 flex items-start justify-between text-sm gap-4"
                >
                  <div className="min-w-0">
                    <div className="flex items-baseline gap-2 flex-wrap">
                      <span className="font-mono tabular font-medium">
                        {fmtCOP(p.amountCents)}
                      </span>
                      <span className="text-[11px] text-op-muted">
                        {METHOD_LABEL[p.method] ?? p.method}
                      </span>
                    </div>
                    <div className="font-mono text-[11px] text-op-muted mt-0.5">
                      {fmtBogotaDateTime(p.periodStart).date} →{" "}
                      {fmtBogotaDateTime(p.periodEnd).date}
                    </div>
                    <div className="text-[11px] text-op-muted mt-0.5">
                      {t("recordedBy", { email: p.recordedByEmail })}
                      {p.note ? ` · ${p.note}` : ""}
                    </div>
                  </div>
                  <div className="font-mono text-[10px] text-op-muted shrink-0">
                    {fmtBogotaDateTime(p.createdAt).date}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <PaymentMethodsPanel
        restaurantId={id}
        initialEnabled={resolveEnabledPaymentMethods(rest.enabledPaymentMethods)}
        breBCredentials={!!rest.kushkiBreBPublicKey && !!rest.kushkiBreBPrivateKeyEnc}
      />

      <ModulesPanel
        restaurantId={id}
        initialEnabled={resolveEnabledModules(rest.enabledModules)}
      />

      {/* Facturas DIAN rechazadas por causas ya corregidas: revisar y
          recuperar en lote (sólo con facturación electrónica activa). */}
      {resolveEnabledModules(rest.enabledModules).includes("einvoicing") && (
        <DianRecoveryPanel restaurantId={id} />
      )}

      <GroupAssignPanel
        restaurantId={id}
        initialGroupId={rest.groupId}
        groups={allGroups}
        currentLegalEntityName={currentLegalEntity?.name ?? null}
      />

      <div className="mb-4">
        <AdminAiConfig
          restaurantId={id}
          initial={{
            aiInsightsEnabled: rest.aiInsightsEnabled,
            aiDailyMessageLimit: rest.aiDailyMessageLimit,
          }}
        />
      </div>

      <AdminSalesRep
        restaurantId={id}
        comerciales={comerciales}
        initialSalesRepUserId={rest.salesRepUserId}
        initialSalesRepCommissionBps={rest.salesRepCommissionBps}
        platformDefaultBps={platformConfig?.salesCommissionBps ?? 1000}
        repDefaultBps={
          rest.salesRepUserId
            ? (comerciales.find((c) => c.id === rest.salesRepUserId)?.commissionBps ?? null)
            : null
        }
      />

      <div className="rounded-2xl border border-op-border bg-op-surface p-4 mb-4">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="font-mono text-[10px] tracking-wider uppercase text-op-muted">
              {t("paymentsCardTitle")}
            </div>
            <div className="text-sm mt-1">
              {rest.kushkiOnboardingStatus === "active"
                ? t("paymentsActive")
                : rest.kushkiOnboardingStatus === "not_started"
                  ? t("paymentsNotStarted")
                  : t("paymentsStatus", { status: rest.kushkiOnboardingStatus })}
            </div>
          </div>
          <Link
            href={`/admin/restaurants/${id}/pagos`}
            className="h-9 px-4 rounded-full bg-ink text-bone text-sm font-medium inline-flex items-center shrink-0"
          >
            {t("viewDetails")}
          </Link>
        </div>
      </div>

      <div className="rounded-2xl border border-op-border bg-op-surface p-4 mb-4">
        <div className="font-mono text-[10px] tracking-wider uppercase text-op-muted mb-3">
          {t("serviceModeTitle")}
        </div>
        <ServiceModePicker
          restaurantId={id}
          serviceMode={rest.serviceMode}
        />
        <div className="text-[11px] text-op-muted mt-2">
          {rest.serviceMode === "counter"
            ? t("serviceModeCounter")
            : t("serviceModeTable")}
        </div>
      </div>

      <div className="rounded-2xl border border-op-border bg-op-surface p-4 mb-4">
        <div className="flex items-start justify-between gap-4 mb-2">
          <div className="min-w-0">
            <div className="font-mono text-[10px] tracking-wider uppercase text-op-muted">
              {t("pickupTitle")}
            </div>
            <div className="text-sm mt-1">
              {t("pickupBody")}
            </div>
          </div>
          <PickupToggle
            restaurantId={id}
            pickupEnabled={rest.pickupEnabled}
          />
        </div>
        <div className="text-[11px] text-op-muted mt-2">
          {t("pickupHint")}
        </div>
        {rest.pickupEnabled && (
          <div className="mt-5 pt-4 border-t border-op-border">
            <PickupSchedulePanel
              restaurantId={id}
              pickupHours={
                rest.pickupHours as Record<string, unknown> | null
              }
              pickupMaxEtaMinutes={rest.pickupMaxEtaMinutes}
            />
          </div>
        )}
      </div>

      <div className="rounded-2xl border border-op-border bg-op-surface p-4 mb-4">
        <div className="font-mono text-[10px] tracking-wider uppercase text-op-muted mb-3">
          {t("activityTitle")}
        </div>
        <Row label={t("rowFirstOrder")}>
          {firstOrder
            ? fmtBogotaDateTime(firstOrder.createdAt).date
            : "—"}
        </Row>
        <Row label={t("rowLastOrder")}>
          {lastOrder ? (
            <>
              {fmtBogotaDateTime(lastOrder.createdAt).date}{" "}
              <span className="text-op-muted">
                ({lastOrder.status})
              </span>
            </>
          ) : (
            "—"
          )}
        </Row>
        <Row label={t("rowPaid")}>{paidCount}</Row>
      </div>

      <UsersPanel
        restaurantId={id}
        initialUsers={operators.map((u) => ({
          id: u.id,
          email: u.email,
          name: u.name,
          role: u.role as "operator" | "terminal" | "mesero" | "kitchen" | "bar" | "comercial",
          createdAt: u.createdAt.toISOString(),
        }))}
      />

      <div className="mb-4">
        <CashBox
          initial={cashSnap}
          snapshotUrl={`/api/admin/restaurants/${id}/cash/snapshot`}
          movementUrl={`/api/admin/restaurants/${id}/cash/movement`}
          tenantSlug={rest.slug}
        />
      </div>

      <DangerZonePanel restaurantId={id} slug={rest.slug} />

      {/* Zona de peligro final: eliminar el comercio entero (con archivo final). */}
      <DeleteRestaurantPanel restaurantId={id} slug={rest.slug} name={rest.name} />
    </div>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-xl border border-op-border bg-op-surface p-3">
      <div className="font-mono text-[10px] tracking-wider uppercase text-op-muted">
        {label}
      </div>
      <div className="font-display text-2xl mt-1">{value}</div>
    </div>
  );
}

function MiniStat({
  label,
  value,
}: {
  label: string;
  value: React.ReactNode;
}) {
  return (
    <div className="rounded-xl border border-op-border bg-op-bg/40 px-3 py-2">
      <div className="font-mono text-[9px] tracking-[0.14em] uppercase text-op-muted">
        {label}
      </div>
      <div className="text-sm mt-0.5">{value}</div>
    </div>
  );
}

function Row({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex justify-between gap-3 py-1.5 text-sm border-t border-op-border first:border-t-0">
      <div className="text-op-muted">{label}</div>
      <div className="text-right">{children}</div>
    </div>
  );
}

function DaysLeft({
  status,
  now,
  date,
  t,
}: {
  status: MembershipStatus;
  now: number;
  date: Date;
  t: Awaited<ReturnType<typeof getTranslations<"opAdmin">>>;
}) {
  const days = Math.floor((date.getTime() - now) / 86400000);
  if (days < 0 && status !== "al_dia")
    return (
      <span className="text-danger font-mono tabular">
        {t("daysLeftExpiredAgo", { days: Math.abs(days) })}
      </span>
    );
  if (days === 0 && status !== "al_dia")
    return (
      <span className="text-[#7F5A1F] font-mono tabular">
        {t("daysLeftToday")}
      </span>
    );
  return (
    <span className="font-mono tabular">{t("daysLeftValue", { days: Math.max(0, days) })}</span>
  );
}

function StatusPill({
  status,
  t,
}: {
  status: MembershipStatus;
  t: Awaited<ReturnType<typeof getTranslations<"opAdmin">>>;
}) {
  const map: Record<MembershipStatus, string> = {
    al_dia: "bg-ok/10 text-[#1E5339] border-ok/30",
    trial: "bg-op-bg text-op-muted border-op-border",
    por_vencer: "bg-[#C98A2E]/15 text-[#7F5A1F] border-[#C98A2E]/50",
    vencido: "bg-danger/10 text-danger border-danger/25",
    suspendido: "bg-ink/80 text-bone border-ink",
  };
  return (
    <span
      className={
        "font-mono text-[10px] tracking-wider uppercase px-2 py-1 rounded border " +
        map[status]
      }
    >
      {t("ms_" + status)}
    </span>
  );
}
