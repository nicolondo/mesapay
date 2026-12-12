"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { fmtCOP } from "@/lib/format";
import { MoneyInput } from "@/components/MoneyInput";
import { MEMBERSHIP_MAX_CENTS } from "@/lib/billing/limits";

type Plan = "trial" | "basic" | "pro";

type PlanOption = {
  value: Plan;
  label: string;
  suggestedPriceCents: number;
};

export function PlanEditor({
  restaurantId,
  plan,
  monthlyPriceCents,
  planOptions,
}: {
  restaurantId: string;
  plan: Plan;
  monthlyPriceCents: number;
  // Opcional para back-compat. Cuando se pasa (caso normal en
  // /admin/restaurants/[id]), refleja el catálogo /admin/plans.
  planOptions?: PlanOption[];
}) {
  const t = useTranslations("opAdminBilling");
  // Defaults usados como fallback si el caller no pasa planOptions —
  // preserva el comportamiento histórico antes del catálogo editable.
  const DEFAULT_PLAN_OPTIONS: PlanOption[] = [
    { value: "trial", label: t("planDefaultTrial"), suggestedPriceCents: 0 },
    { value: "basic", label: t("planDefaultBasic"), suggestedPriceCents: 20_000_000 },
    { value: "pro", label: t("planDefaultPro"), suggestedPriceCents: 40_000_000 },
  ];
  const PLAN_OPTIONS = planOptions ?? DEFAULT_PLAN_OPTIONS;
  const router = useRouter();
  const [selected, setSelected] = useState<Plan>(plan);
  const [priceCop, setPriceCop] = useState(String(Math.round(monthlyPriceCents / 100)));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [, startTx] = useTransition();

  const dirty =
    selected !== plan ||
    Math.round(Number(priceCop) * 100) !== monthlyPriceCents;

  async function save() {
    const cents = Math.round(Number(priceCop) * 100);
    if (!Number.isFinite(cents) || cents < 0) {
      setErr(t("priceInvalid"));
      return;
    }
    if (cents > MEMBERSHIP_MAX_CENTS) {
      setErr(t("priceTooHigh", { max: fmtCOP(MEMBERSHIP_MAX_CENTS) }));
      return;
    }
    setBusy(true);
    setErr(null);
    const res = await fetch(`/api/admin/membership/${restaurantId}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "set_plan",
        plan: selected,
        monthlyPriceCents: cents,
      }),
    });
    setBusy(false);
    if (!res.ok) {
      setErr(t("saveFailed"));
      return;
    }
    startTx(() => router.refresh());
  }

  return (
    <div className="space-y-4">
      <div>
        <div className="font-mono text-[10px] tracking-[0.14em] uppercase text-op-muted mb-2">
          {t("plan")}
        </div>
        {/* En móvil el control segmentado ocupa todo el ancho y las tres
            pastillas se reparten el espacio (los nombres de plan son
            editables y podrían no caber en una fila a 390 px). .mp-seg no
            fija width ni flex, así que estas utilidades sí aplican. */}
        <div className="mp-seg w-full sm:w-auto" role="tablist">
          {PLAN_OPTIONS.map((p) => (
            <button
              key={p.value}
              role="tab"
              aria-selected={selected === p.value}
              onClick={() => {
                setSelected(p.value);
                if (p.value !== plan) {
                  setPriceCop(String(Math.round(p.suggestedPriceCents / 100)));
                } else {
                  setPriceCop(String(Math.round(monthlyPriceCents / 100)));
                }
              }}
              className="mp-seg__i flex-1 min-w-0 justify-center truncate sm:flex-none"
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>
      <div>
        <div className="font-mono text-[10px] tracking-[0.14em] uppercase text-op-muted mb-2">
          {t("monthlyFee")}
        </div>
        <div className="flex items-center gap-2">
          <span className="text-op-muted text-sm">{"$"}</span>
          <MoneyInput
            value={priceCop}
            onChange={setPriceCop}
            className="h-10 w-40 px-3 rounded-lg border border-op-border bg-op-bg font-mono text-sm tabular focus:outline-none focus:border-terracotta"
          />
          <span className="text-op-muted text-xs">{t("perMonthSuffix")}</span>
        </div>
      </div>
      {err && <div className="text-danger text-xs">{err}</div>}
      <div className="flex">
        <button
          onClick={save}
          disabled={busy || !dirty}
          className="mp-btn mp-btn--primary mp-btn--sm"
        >
          {busy ? t("saving") : t("savePlan")}
        </button>
      </div>
    </div>
  );
}

export function RecordPaymentForm({
  restaurantId,
  suggestedAmountCents,
}: {
  restaurantId: string;
  suggestedAmountCents: number;
}) {
  const t = useTranslations("opAdminBilling");
  const router = useRouter();
  const [amountCop, setAmountCop] = useState(
    String(Math.round(suggestedAmountCents / 100)),
  );
  const [method, setMethod] = useState<"manual_cash" | "manual_transfer" | "wompi">(
    "manual_transfer",
  );
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [, startTx] = useTransition();

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const cents = Math.round(Number(amountCop) * 100);
    if (!Number.isFinite(cents) || cents < 0) {
      setErr(t("amountInvalid"));
      return;
    }
    if (cents > MEMBERSHIP_MAX_CENTS) {
      setErr(t("amountTooHigh", { max: fmtCOP(MEMBERSHIP_MAX_CENTS) }));
      return;
    }
    setBusy(true);
    setErr(null);
    const res = await fetch(`/api/admin/membership/${restaurantId}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "record_payment",
        amountCents: cents,
        method,
        note: note.trim() || undefined,
      }),
    });
    setBusy(false);
    if (!res.ok) {
      setErr(t("recordFailed"));
      return;
    }
    setNote("");
    startTx(() => router.refresh());
  }

  return (
    <form onSubmit={submit} className="space-y-2">
      {/* Móvil: grilla de 2 columnas (monto | método) con la nota y el botón
          a todo el ancho. Con flex-wrap los cuatro controles de anchos
          distintos caían en tres filas desparejas. En md+ vuelve a la fila. */}
      <div className="grid grid-cols-2 gap-2 md:flex md:flex-wrap md:items-end">
        <label className="flex flex-col min-w-0">
          <span className="font-mono text-[10px] tracking-wider uppercase text-op-muted mb-1">
            {t("amountCop")}
          </span>
          <MoneyInput
            value={amountCop}
            onChange={setAmountCop}
            className="h-10 md:h-9 w-full md:w-36 px-2 rounded-lg border border-op-border bg-op-bg font-mono text-sm tabular"
          />
        </label>
        <label className="flex flex-col min-w-0">
          <span className="font-mono text-[10px] tracking-wider uppercase text-op-muted mb-1">
            {t("method")}
          </span>
          <select
            value={method}
            onChange={(e) =>
              setMethod(e.target.value as typeof method)
            }
            className="h-10 md:h-9 w-full md:w-auto px-2 rounded-lg border border-op-border bg-op-bg text-sm"
          >
            <option value="manual_transfer">{t("methodTransfer")}</option>
            <option value="manual_cash">{t("methodCash")}</option>
            <option value="wompi">{t("methodWompi")}</option>
          </select>
        </label>
        <label className="flex flex-col col-span-2 md:col-span-1 md:flex-1 md:min-w-[180px]">
          <span className="font-mono text-[10px] tracking-wider uppercase text-op-muted mb-1">
            {t("noteOptional")}
          </span>
          <input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={240}
            placeholder={t("notePlaceholder")}
            className="h-10 md:h-9 w-full px-2 rounded-lg border border-op-border bg-op-bg text-sm"
          />
        </label>
        <button
          type="submit"
          disabled={busy}
          className="mp-btn mp-btn--accent mp-btn--sm col-span-2 w-full md:col-span-1 md:w-auto"
        >
          {busy ? t("recording") : t("markPayment")}
        </button>
      </div>
      {err && <div className="text-danger text-xs">{err}</div>}
      <div className="text-[11px] text-op-muted">
        {t("recordPaymentHint")}
      </div>
    </form>
  );
}

/**
 * Confirmar a mano el débito que Kushki YA cobró y cuyo webhook no llegó.
 *
 * Sólo se muestra cuando hay un cobro programado en el pasado y la suscripción
 * está sana (la misma condición que enciende la alerta «cobro automático sin
 * confirmar»). Lo ÚNICO que se teclea es el ticket: la fecha y el importe los
 * pone el cobro programado, así que no hay manera de registrar un mes que
 * Kushki no cobró. MESAPAY no le pregunta nada a Kushki — el administrador da
 * fe del cobro, y por eso el formulario lo dice y pide confirmación.
 */
export function ConfirmDebitForm({
  restaurantId,
  dueAtLabel,
  amountLabel,
  covered,
  cycleAtIso,
  candidates,
}: {
  restaurantId: string;
  /** El cobro pendiente que se va a confirmar, ya formateado. */
  dueAtLabel: string;
  /** El importe pactado en la suscripción, ya formateado. */
  amountLabel: string;
  /**
   * Si el período ya cubre ese ciclo (misma regla pura que el servidor), hay
   * que preguntar: el cobro puede ser el mismo dinero de un pago ya anotado o
   * uno aparte, y sólo el administrador lo sabe.
   */
  covered: boolean;
  /** El ciclo que esta pantalla mostró; viaja con la petición. */
  cycleAtIso: string;
  /** Pagos manuales que podrían ser este mismo cobro. */
  candidates: { id: string; label: string; note: string | null }[];
}) {
  const t = useTranslations("opAdminBilling");
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [ticket, setTicket] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // El resultado se guarda y se muestra hasta que el administrador lo cierra:
  // al refrescar, esta sección desaparece (ya no hay nada sin confirmar) y el
  // mensaje se iría con ella sin que le diera tiempo a leerlo.
  const [done, setDone] = useState<string | null>(null);
  const [, startTx] = useTransition();

  const [linkId, setLinkId] = useState<string | null>(null);

  async function submit(e: React.FormEvent, link?: string) {
    e.preventDefault();
    const digits = ticket.trim();
    if (!/^\d{6,40}$/.test(digits)) {
      setErr(t("confirmDebitTicketInvalid"));
      return;
    }
    const aviso = link
      ? "confirmDebitConfirmLink"
      : covered
        ? "confirmDebitConfirmSeparate"
        : "confirmDebitConfirm";
    if (!window.confirm(t(aviso, { ticket: digits, amount: amountLabel }))) return;
    setBusy(true);
    setErr(null);
    let res: Response;
    let body: { error?: string; status?: "extended" | "recorded_no_extension" | "linked" | "duplicate" };
    try {
      res = await fetch(`/api/admin/membership/${restaurantId}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
        action: "confirm_debit", ticketNumber: digits, expectedCycleAt: cycleAtIso,
        ...(link ? { linkPaymentId: link } : {}),
      }),
      });
      body = (await res.json().catch(() => ({}))) as typeof body;
    } catch {
      // Un fallo de red no puede dejar el botón inservible para siempre.
      setErr(t("confirmDebitFailed"));
      return;
    } finally {
      setBusy(false);
    }
    if (!res.ok) {
      // Cada rechazo tiene su propio texto: el administrador necesita saber si
      // falta la suscripción, si alguien ya la canceló o si el ticket es de
      // otro comercio.
      const byError: Record<string, string> = {
        no_subscription: "confirmDebitNoSubscription",
        no_unconfirmed_debit: "confirmDebitNothingPending",
        ticket_in_use: "confirmDebitTicketInUse",
        invalid_amount: "confirmDebitInvalidAmount",
        link_not_eligible: "confirmDebitLinkNotEligible",
        cycle_changed: "confirmDebitCycleChanged",
      };
      setErr(t(byError[body.error ?? ""] ?? "confirmDebitFailed"));
      // El ciclo cambió mientras la ficha estaba abierta: la pantalla tiene
      // que traer el nuevo, o el administrador seguiría confirmando el viejo.
      if (body.error === "cycle_changed") startTx(() => router.refresh());
      return;
    }
    setDone(
      t(
        body.status === "duplicate"
          ? "confirmDebitAlreadyDone"
          : body.status === "linked"
            ? "confirmDebitLinked"
            : body.status === "recorded_no_extension"
              ? "confirmDebitSeparate"
              : "confirmDebitDone",
      ),
    );
    setTicket("");
  }

  if (done) {
    return (
      <div className="space-y-2">
        <div className="text-ok text-sm" role="status">
          {done}
        </div>
        <button
          type="button"
          onClick={() => {
            // Si el ciclo sigue pendiente (el ticket era de otro ciclo y
            // respondió «ya estaba»), la `key` de la página no cambia: sin
            // soltar el resultado aquí, el administrador no podría teclear el
            // número correcto sin recargar la pantalla.
            setDone(null);
            setOpen(false);
            startTx(() => router.refresh());
          }}
          className="mp-btn mp-btn--primary mp-btn--sm w-full sm:w-auto"
        >
          {t("confirmDebitClose")}
        </button>
      </div>
    );
  }

  if (!open) {
    return (
      <div className="space-y-2">
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="mp-btn mp-btn--accent mp-btn--sm w-full sm:w-auto"
        >
          {t("confirmDebitCta")}
        </button>
        <div className="text-[11px] text-op-muted">{t("confirmDebitIntro")}</div>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="space-y-2">
      {/* Qué se va a registrar, en texto: el administrador no lo teclea, así
          que tiene que verlo antes de confirmar. */}
      <div className="text-xs text-op-muted">
        {covered
          ? t("confirmDebitWhatCovered", { amount: amountLabel, date: dueAtLabel })
          : t("confirmDebitWhat", { amount: amountLabel, date: dueAtLabel })}
      </div>
      {/* Móvil: el ticket (18 dígitos) y el botón, cada uno a todo el ancho.
          En md+ van en una fila. */}
      <div className="flex flex-col gap-2 md:flex-row md:flex-wrap md:items-end">
        <label className="flex flex-col min-w-0 md:flex-1 md:min-w-[220px]">
          <span className="font-mono text-[10px] tracking-wider uppercase text-op-muted mb-1">
            {t("confirmDebitTicket")}
          </span>
          <input
            value={ticket}
            onChange={(e) => setTicket(e.target.value)}
            inputMode="numeric"
            autoComplete="off"
            maxLength={40}
            placeholder={t("confirmDebitTicketPlaceholder")}
            className="h-10 md:h-9 w-full px-2 rounded-lg border border-op-border bg-op-bg font-mono text-sm tabular"
          />
        </label>
        {!covered && (
          <button
            type="submit"
            disabled={busy}
            className="mp-btn mp-btn--accent mp-btn--sm w-full md:w-auto"
          >
            {busy ? t("confirmDebitBusy") : t("confirmDebitSubmit")}
          </button>
        )}
      </div>
      {/* Período ya cubierto: la pregunta es de quién es el dinero, y sólo el
          administrador la puede responder. Con candidatos, puede señalar cuál
          es; sin ellos, sólo queda registrarlo aparte. */}
      {covered && (
        <div className="space-y-2 rounded-lg border border-op-border bg-op-bg/60 p-3">
          <div className="text-xs font-medium">{t("confirmDebitWhichMoney")}</div>
          {candidates.length > 0 && (
            <ul className="space-y-1.5">
              {candidates.map((c) => (
                <li key={c.id} className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between">
                  <label className="flex items-start gap-2 min-w-0 text-sm">
                    <input
                      type="radio"
                      name="confirm-debit-link"
                      checked={linkId === c.id}
                      onChange={() => setLinkId(c.id)}
                      className="mt-1 h-4 w-4 shrink-0 accent-terracotta"
                    />
                    <span className="min-w-0">
                      <span className="tabular">{c.label}</span>
                      {c.note && <span className="block text-[11px] text-op-muted">{c.note}</span>}
                    </span>
                  </label>
                  <button
                    type="button"
                    disabled={busy || linkId !== c.id}
                    onClick={(e) => submit(e, c.id)}
                    className="mp-btn mp-btn--primary mp-btn--sm w-full sm:w-auto sm:shrink-0"
                  >
                    {busy ? t("confirmDebitBusy") : t("confirmDebitSameCharge")}
                  </button>
                </li>
              ))}
            </ul>
          )}
          <button
            type="submit"
            disabled={busy}
            className="mp-btn mp-btn--accent mp-btn--sm w-full sm:w-auto"
          >
            {busy ? t("confirmDebitBusy") : t("confirmDebitSeparateCharge")}
          </button>
        </div>
      )}
      {err && <div className="text-danger text-xs" role="alert">{err}</div>}
      <div className="text-[11px] text-op-muted">{t("confirmDebitHint")}</div>
    </form>
  );
}

export function SuspendButton({
  restaurantId,
  suspended,
}: {
  restaurantId: string;
  suspended: boolean;
}) {
  const t = useTranslations("opAdminBilling");
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [, startTx] = useTransition();

  async function toggle() {
    const next = !suspended;
    const label = next
      ? t("suspendConfirm")
      : t("reactivateConfirm");
    if (!window.confirm(label)) return;
    setBusy(true);
    const res = await fetch(`/api/admin/membership/${restaurantId}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "set_suspended", suspended: next }),
    });
    setBusy(false);
    if (!res.ok) {
      alert(t("changeFailed"));
      return;
    }
    startTx(() => router.refresh());
  }

  return (
    <button
      onClick={toggle}
      disabled={busy}
      className={
        "h-8 px-3 rounded-full text-xs font-medium border " +
        (suspended
          ? "bg-ok/10 text-[#1E5339] border-ok/30"
          : "bg-danger/10 text-danger border-danger/30")
      }
    >
      {suspended ? t("reactivate") : t("suspend")}
    </button>
  );
}

export function ServiceModePicker({
  restaurantId,
  serviceMode,
}: {
  restaurantId: string;
  serviceMode: "table" | "counter";
}) {
  const t = useTranslations("opAdminBilling");
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [, startTx] = useTransition();

  async function set(next: "table" | "counter") {
    if (next === serviceMode || busy) return;
    const confirmMsg =
      next === "counter"
        ? t("serviceModeCounterConfirm")
        : t("serviceModeTableConfirm");
    if (!window.confirm(confirmMsg)) return;
    setBusy(true);
    const res = await fetch(`/api/admin/membership/${restaurantId}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "set_service_mode", serviceMode: next }),
    });
    setBusy(false);
    if (!res.ok) {
      alert(t("serviceModeChangeFailed"));
      return;
    }
    startTx(() => router.refresh());
  }

  return (
    <div className="flex gap-2 flex-wrap">
      {(
        [
          { value: "table", label: t("serviceModeTable") },
          { value: "counter", label: t("serviceModeCounter") },
        ] as const
      ).map((o) => (
        <button
          key={o.value}
          onClick={() => set(o.value)}
          disabled={busy}
          className={
            "h-8 px-3 rounded-full text-xs border disabled:opacity-60 " +
            (serviceMode === o.value
              ? "bg-ink text-bone border-ink"
              : "bg-op-bg border-op-border")
          }
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function PickupToggle({
  restaurantId,
  pickupEnabled,
}: {
  restaurantId: string;
  pickupEnabled: boolean;
}) {
  const t = useTranslations("opAdminBilling");
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [, startTx] = useTransition();

  async function toggle() {
    const next = !pickupEnabled;
    if (next && !window.confirm(t("pickupEnableConfirm"))) return;
    setBusy(true);
    const res = await fetch(`/api/admin/membership/${restaurantId}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "set_pickup_enabled",
        pickupEnabled: next,
      }),
    });
    setBusy(false);
    if (!res.ok) {
      alert(t("changeFailed"));
      return;
    }
    startTx(() => router.refresh());
  }

  return (
    <button
      onClick={toggle}
      disabled={busy}
      className={
        "h-8 px-3 rounded-full text-xs border disabled:opacity-60 " +
        (pickupEnabled
          ? "bg-ink text-bone border-ink"
          : "bg-op-bg border-op-border")
      }
    >
      {pickupEnabled ? t("pickupEnabled") : t("pickupDisabled")}
    </button>
  );
}

type DayCode = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";
type Window = { from: string; to: string };
type PickupHoursInput = Record<DayCode, Window[]>;

const DAY_ORDER: { key: DayCode; tKey: string }[] = [
  { key: "mon", tKey: "dayMon" },
  { key: "tue", tKey: "dayTue" },
  { key: "wed", tKey: "dayWed" },
  { key: "thu", tKey: "dayThu" },
  { key: "fri", tKey: "dayFri" },
  { key: "sat", tKey: "daySat" },
  { key: "sun", tKey: "daySun" },
];

const EMPTY_HOURS: PickupHoursInput = {
  mon: [],
  tue: [],
  wed: [],
  thu: [],
  fri: [],
  sat: [],
  sun: [],
};

const DEFAULT_HOURS: PickupHoursInput = {
  mon: [{ from: "11:00", to: "22:00" }],
  tue: [{ from: "11:00", to: "22:00" }],
  wed: [{ from: "11:00", to: "22:00" }],
  thu: [{ from: "11:00", to: "22:00" }],
  fri: [{ from: "11:00", to: "22:00" }],
  sat: [{ from: "11:00", to: "22:00" }],
  sun: [{ from: "11:00", to: "22:00" }],
};

function normalizeHours(
  raw: Record<string, unknown> | null | undefined,
): PickupHoursInput | null {
  if (!raw) return null;
  const out: PickupHoursInput = { ...EMPTY_HOURS };
  let any = false;
  for (const day of DAY_ORDER) {
    const arr = (raw as Record<string, unknown>)[day.key];
    if (!Array.isArray(arr)) continue;
    const windows: Window[] = [];
    for (const w of arr) {
      if (!w || typeof w !== "object") continue;
      const { from, to } = w as Record<string, unknown>;
      if (typeof from !== "string" || typeof to !== "string") continue;
      windows.push({ from, to });
    }
    if (windows.length) {
      out[day.key] = windows;
      any = true;
    }
  }
  return any ? out : null;
}

export function PickupSchedulePanel({
  restaurantId,
  pickupHours,
  pickupMaxEtaMinutes,
}: {
  restaurantId: string;
  pickupHours: Record<string, unknown> | null;
  pickupMaxEtaMinutes: number | null;
}) {
  const t = useTranslations("opAdminBilling");
  const router = useRouter();
  const normalized = normalizeHours(pickupHours);
  const [mode, setMode] = useState<"always" | "custom">(
    normalized ? "custom" : "always",
  );
  const [draft, setDraft] = useState<PickupHoursInput>(
    normalized ?? DEFAULT_HOURS,
  );
  const [capOn, setCapOn] = useState<boolean>(
    pickupMaxEtaMinutes != null && pickupMaxEtaMinutes > 0,
  );
  const [capInput, setCapInput] = useState<string>(
    String(pickupMaxEtaMinutes ?? 45),
  );
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [, startTx] = useTransition();

  function setWindow(day: DayCode, idx: number, patch: Partial<Window>) {
    setDraft((d) => ({
      ...d,
      [day]: d[day].map((w, i) => (i === idx ? { ...w, ...patch } : w)),
    }));
  }

  function addWindow(day: DayCode) {
    setDraft((d) => ({
      ...d,
      [day]: [...d[day], { from: "11:00", to: "22:00" }],
    }));
  }

  function removeWindow(day: DayCode, idx: number) {
    setDraft((d) => ({
      ...d,
      [day]: d[day].filter((_, i) => i !== idx),
    }));
  }

  async function save() {
    setBusy(true);
    setErr(null);
    setOk(null);
    // Hours save
    const hoursPayload: PickupHoursInput | null =
      mode === "always" ? null : draft;
    if (hoursPayload) {
      for (const day of DAY_ORDER) {
        for (const w of hoursPayload[day.key]) {
          if (w.from >= w.to) {
            setBusy(false);
            setErr(t("closeAfterOpen", { day: t(day.tKey) }));
            return;
          }
        }
      }
    }
    const hoursRes = await fetch(`/api/admin/membership/${restaurantId}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "set_pickup_hours",
        hours: hoursPayload,
      }),
    });
    if (!hoursRes.ok) {
      setBusy(false);
      setErr(t("hoursSaveFailed"));
      return;
    }

    // Cap save
    const cap = capOn ? Number(capInput) : null;
    if (cap != null && (!Number.isFinite(cap) || cap < 5 || cap > 240)) {
      setBusy(false);
      setErr(t("etaCapInvalid"));
      return;
    }
    const capRes = await fetch(`/api/admin/membership/${restaurantId}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "set_pickup_max_eta",
        maxEtaMinutes: cap,
      }),
    });
    setBusy(false);
    if (!capRes.ok) {
      setErr(t("etaCapPartialFail"));
      return;
    }
    setOk(t("saved"));
    startTx(() => router.refresh());
  }

  return (
    <div className="space-y-4">
      <div>
        <div className="font-mono text-[10px] tracking-wider uppercase text-op-muted mb-2">
          {t("hoursTitle")}
        </div>
        <div className="flex gap-2 mb-3">
          {(
            [
              { v: "always", label: t("hoursAlways") },
              { v: "custom", label: t("hoursCustom") },
            ] as const
          ).map((o) => (
            <button
              key={o.v}
              type="button"
              onClick={() => setMode(o.v)}
              className={
                "h-8 px-3 rounded-full text-xs border " +
                (mode === o.v
                  ? "bg-ink text-bone border-ink"
                  : "bg-op-bg border-op-border")
              }
            >
              {o.label}
            </button>
          ))}
        </div>
        {mode === "custom" && (
          <ul className="space-y-2">
            {DAY_ORDER.map((day) => (
              <li
                key={day.key}
                // Móvil: el día arriba y las franjas debajo. Con la columna
                // fija de 96 px más dos <input type="time"> y el botón ×,
                // la fila medía ~350 px y desbordaba la tarjeta (318 px).
                className="flex flex-col gap-1 py-2 border-t border-op-border first:border-t-0 sm:flex-row sm:items-start sm:gap-3"
              >
                <div className="text-sm sm:w-24 sm:shrink-0 sm:pt-1">{t(day.tKey)}</div>
                <div className="flex-1 min-w-0 space-y-1.5">
                  {draft[day.key].length === 0 ? (
                    <div className="text-xs text-op-muted">{t("closed")}</div>
                  ) : (
                    draft[day.key].map((w, idx) => (
                      <div key={idx} className="flex items-center gap-2">
                        <input
                          type="time"
                          value={w.from}
                          onChange={(e) =>
                            setWindow(day.key, idx, { from: e.target.value })
                          }
                          className="h-9 sm:h-8 min-w-0 px-2 rounded-lg border border-op-border bg-op-bg font-mono text-xs tabular"
                        />
                        <span className="text-op-muted text-xs shrink-0" aria-hidden>{"–"}</span>
                        <input
                          type="time"
                          value={w.to}
                          onChange={(e) =>
                            setWindow(day.key, idx, { to: e.target.value })
                          }
                          className="h-9 sm:h-8 min-w-0 px-2 rounded-lg border border-op-border bg-op-bg font-mono text-xs tabular"
                        />
                        <button
                          type="button"
                          onClick={() => removeWindow(day.key, idx)}
                          className="h-8 w-8 sm:h-7 sm:w-7 shrink-0 rounded-full border border-op-border text-op-muted hover:text-danger hover:border-danger/40 text-xs"
                          aria-label={t("removeWindow")}
                        >
                          {"×"}
                        </button>
                      </div>
                    ))
                  )}
                  <button
                    type="button"
                    onClick={() => addWindow(day.key)}
                    className="font-mono text-[10px] tracking-wider uppercase text-terracotta hover:underline"
                  >
                    {t("addWindow")}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="pt-3 border-t border-op-border">
        <div className="font-mono text-[10px] tracking-wider uppercase text-op-muted mb-2">
          {t("etaCapTitle")}
        </div>
        <div className="flex items-center gap-3 flex-wrap">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={capOn}
              onChange={(e) => setCapOn(e.target.checked)}
            />
            <span>{t("etaCapLabel")}</span>
          </label>
          <input
            type="number"
            value={capInput}
            onChange={(e) => setCapInput(e.target.value)}
            min={5}
            max={240}
            step={5}
            disabled={!capOn}
            className="h-9 w-24 px-2 rounded-lg border border-op-border bg-op-bg font-mono text-sm tabular disabled:opacity-50"
          />
          <span className="text-op-muted text-xs">{t("minutesAbbr")}</span>
        </div>
        <div className="text-[11px] text-op-muted mt-1">
          {t("etaCapHint")}
        </div>
      </div>

      {err && <div className="text-danger text-xs">{err}</div>}
      {ok && <div className="text-ok text-xs">{ok}</div>}
      <button
        onClick={save}
        disabled={busy}
        className="mp-btn mp-btn--primary mp-btn--sm"
      >
        {busy ? t("saving") : t("saveHours")}
      </button>
    </div>
  );
}

export { fmtCOP };
