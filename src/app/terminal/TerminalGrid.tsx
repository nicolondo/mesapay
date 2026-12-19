"use client";

import { scrollDialogStickyHeaderNestedBoneCenter } from "@/components/ui/scrollDialogStickyHeader";
import { displayOrderCode } from "@/lib/orderCode";
import { MoneyInput } from "@/components/MoneyInput";

import { useMemo, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { fmtCOP } from "@/lib/format";
import { isCashMethod } from "@/lib/payments/methods";
import { useVisibleEventSource } from "@/lib/useVisibleEventSource";
import { useApiError } from "@/lib/useApiError";
import { useClock } from "@/lib/browser/clock";
import { TerminalPicker, useTerminalChoice } from "@/components/payments/TerminalPicker";
import type { SalonSortOptions } from "@/lib/tables/sortTables";
import {
  isTerminalPhonePaidHighlighted,
  sortTablesForTerminal,
  type TerminalTableState,
} from "@/lib/tables/terminalOrder";
import type { TableVisualState } from "@/lib/walkoutRisk";
import type { TerminalChargeState } from "@/lib/tables/terminalCharge";
import type { TerminalAmountView } from "@/lib/payments/terminalAmount";
import { TerminalAmountNote, terminalChargeOutcomeText } from "@/components/payments/TerminalAmountNote";
import { TerminalPrintActions } from "./TerminalPrintActions";
import {
  PhonePaidDetailButton,
  usePhonePaidDetail,
  type PhonePaidDetailTarget,
} from "@/app/operator/tables/PhonePaidDetailSheet";
import { isPhonePaidDetailAvailable } from "@/lib/tables/phonePaid";

export type TableState = TerminalTableState;

export type PendingPayment = {
  id: string;
  method: string;
  amountCents: number;
  tipCents: number;
  // Only set for cash payments where the diner declared upfront.
  cashTenderCents: number | null;
  createdAt: string;
  /**
   * Plata en vuelo: el cobro ya se envió al datáfono (o es un pago en línea
   * en curso). Hay que esperar su resultado; no se vuelve a enviar.
   */
  inFlight: boolean;
  /** Kushki aprobó otro monto que no se liquidó solo (a conciliar). */
  amountMismatch?: TerminalAmountView | null;
};

export type GuestGroup = {
  name: string;
  subtotalCents: number;
  items: { id: string; name: string; qty: number; priceCents: number }[];
};

export type OrderItem = {
  id: string;
  name: string;
  qty: number;
  priceCents: number;
  guestName: string | null;
};

export type TableCard = {
  tableId: string;
  number: number;
  label: string | null;
  state: TableState;
  orderId: string | null;
  /** La factura (o comprobante) de la cuenta, si ya se emitió. */
  invoiceId: string | null;
  shortCode: string | null;
  subtotalCents: number;
  outstandingCents: number;
  paidCents: number;
  pendingPayments: PendingPayment[];
  pendingTerminalAmountCents: number | null;
  pendingTerminalRequestedAt: string | null;
  pendingCashAmountCents: number | null;
  pendingCashRequestedAt: string | null;
  items: OrderItem[];
  guestGroups: GuestGroup[];
  approvedSummaries: {
    id: string;
    method: string;
    amountCents: number;
    tipCents: number;
    settledAt: string | null;
    /** El datáfono aprobó otro monto: propina o parcial (terminalAmount.ts). */
    amount?: TerminalAmountView | null;
  }[];
  // Lo que mira el ORDEN de la grilla (regla del salón, ver
  // src/lib/tables/terminalOrder.ts). No cambia el color ni el rótulo.
  /** Cuenta abierta: estado visual del salón. Null en libres y pagadas. */
  visualState: TableVisualState | null;
  /** La mesa llamó al mesero y nadie atendió todavía. */
  needsWaiter: boolean;
  /** Sólo `paid`: cuándo se cerró la cuenta (ISO). */
  paidAt: string | null;
  /** Sólo `paid`: la cerró el comensal desde su celular. */
  paidFromPhone: boolean;
  /**
   * ¿Se puede EMPEZAR el cobro desde la ficha («Cobrar»)? Si no, por qué
   * (src/lib/tables/terminalCharge.ts).
   */
  charge: TerminalChargeState;
};

export function TerminalGrid({
  tenantSlug,
  tenantName,
  tables,
  devices,
  initialTime,
  phonePaidHighlightMinutes,
}: {
  tenantSlug: string;
  tenantName: string;
  tables: TableCard[];
  // Datáfonos del comercio disponibles; con varios, se elige al cobrar.
  devices: { id: string; label: string }[];
  // Hora del servidor al armar la página: arranca el reloj del cliente para
  // que la hidratación y el primer render coincidan.
  initialTime: number;
  // Minutos que una mesa que acaba de pagar desde el celular va de primera
  // (Restaurant.phonePaidHighlightMinutes; 0 = apagado).
  phonePaidHighlightMinutes: number;
}) {
  const tr = useTranslations("opTerminal");
  const router = useRouter();
  const [, startTx] = useTransition();
  const [openTable, setOpenTable] = useState<TableCard | null>(null);
  // Lo que dijo el último cobro sobre el monto (propina del datáfono, parcial
  // o «monto cobrado distinto»): queda arriba aunque la ficha se cierre.
  const [amountNotice, setAmountNotice] = useState<string | null>(null);
  // A qué datáfono va el cobro: el único, o el último elegido en este aparato.
  const terminalChoice = useTerminalChoice(devices, tenantSlug);

  // Live-refresh via SSE. The grid lives or dies on this — once a payment
  // settles via webhook, we want the colour + amount to change without the
  // operator hitting reload. Visibility-aware: libera el socket cuando la
  // pestaña queda en segundo plano (HTTP/1.1 cap de ~6 conexiones).
  const lastRef = useRef(0);
  const refresh = () => startTx(() => router.refresh());
  useVisibleEventSource(
    `/api/tenant/${tenantSlug}/events`,
    (es) =>
      es.addEventListener("message", () => {
        const now = Date.now();
        if (now - lastRef.current < 600) return;
        lastRef.current = now;
        refresh();
      }),
    refresh,
  );

  // Stats strip at the top — quick scan of the floor.
  const stats = useMemo(() => {
    let free = 0,
      open = 0,
      paid = 0,
      terminalReq = 0,
      cashReq = 0,
      outstanding = 0;
    for (const t of tables) {
      if (t.state === "free") free++;
      else if (t.state === "paid") paid++;
      else open++;
      if (t.state === "terminal_requested") terminalReq++;
      if (t.state === "cash_requested") cashReq++;
      outstanding += t.outstandingCents;
    }
    return { free, open, paid, terminalReq, cashReq, outstanding };
  }, [tables]);

  // Reloj del cliente (tick de 10 s): nada avisa cuando VENCE el resalte de
  // la mesa que pagó desde el celular, así que "ahora" se reevalúa acá y la
  // mesa baja sola a su lugar sin esperar un refresh del servidor.
  const now = useClock(initialTime);
  // «Ver qué pagó»: una sola hoja, fuera de la grilla (no se cierra si la
  // tarjeta cambia de sitio al vencer el resalte).
  const phonePaid = usePhonePaidDetail();
  const sortOpts = useMemo<SalonSortOptions>(
    () => ({ now, phonePaidHighlightMinutes }),
    [now, phonePaidHighlightMinutes],
  );

  // ORDEN: el mismo del salón del admin (/operator/tables). Primero la mesa
  // que acaba de pagar desde el celular, después las cuentas abiertas — las
  // que piden cobro arriba — y al final las pagadas y las libres; cada grupo
  // por número. Antes el datáfono sólo subía las que pedían datáfono o
  // efectivo y dejaba TODO lo demás por número, con las pagadas mezcladas
  // entre las abiertas. `tables` llega nuevo con cada refresh (SSE) y `now`
  // cambia cada 10 s: el orden es determinista (grupo + número), así que la
  // grilla sólo se mueve cuando una mesa de verdad cambia de grupo, y React
  // reubica cada tarjeta por su `key`.
  const sortedTables = useMemo(
    () => sortTablesForTerminal(tables, sortOpts),
    [tables, sortOpts],
  );

  return (
    <div className="px-5 py-6">
      <div className="flex items-center justify-between flex-wrap gap-3 mb-4">
        <div>
          <div className="font-mono text-[10px] tracking-[0.18em] uppercase opacity-60">
            {tenantName}
          </div>
          <div className="font-display text-3xl">{tr("liveTables")}</div>
        </div>
        <div className="flex gap-2 flex-wrap">
          {stats.terminalReq > 0 && (
            <Stat
              label={tr("statTerminalRequested")}
              value={String(stats.terminalReq)}
              tint="bg-terracotta-2 text-bone"
              solid
            />
          )}
          {stats.cashReq > 0 && (
            <Stat
              label={tr("statCashRequested")}
              value={String(stats.cashReq)}
              tint="bg-[#2E6B4C] text-bone"
              solid
            />
          )}
          <Stat label={tr("statFree")} value={String(stats.free)} tint="bg-bone/10" />
          <Stat label={tr("statOpen")} value={String(stats.open)} tint="bg-terracotta/20" />
          <Stat label={tr("statPaid")} value={String(stats.paid)} tint="bg-ok/20" />
          <Stat
            label={tr("statOutstanding")}
            value={fmtCOP(stats.outstanding)}
            tint="bg-[#C98A2E]/25"
          />
        </div>
      </div>

      {amountNotice && (
        <div
          role="status"
          className="mb-4 flex items-start justify-between gap-3 rounded-xl border border-terracotta/60 bg-terracotta/15 px-4 py-3 text-sm"
        >
          <span>{amountNotice}</span>
          <button type="button" onClick={() => setAmountNotice(null)} className="shrink-0 text-xs underline opacity-80">
            {tr("close")}
          </button>
        </div>
      )}

      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-3">
        {sortedTables.map((t) => (
          <TableTile
            key={t.tableId}
            t={t}
            now={now}
            highlight={isTerminalPhonePaidHighlighted(t, sortOpts)}
            // Misma regla que Mesas y que el servidor: mientras la tarjeta
            // siga «recién pagada» y la cuenta la haya cerrado el celular.
            showDetail={
              t.state === "paid" &&
              t.orderId != null &&
              isPhonePaidDetailAvailable(t.paidAt, now, {
                paidFromPhone: t.paidFromPhone,
                phonePaidHighlightMinutes,
              })
            }
            onOpenDetail={phonePaid.open}
            onOpen={() => setOpenTable(t)}
          />
        ))}
      </div>

      {phonePaid.sheet}

      {openTable && (
        <DetailSheet
          tenantSlug={tenantSlug}
          table={openTable}
          devices={devices}
          chosenDevice={terminalChoice.selected}
          onChooseDevice={terminalChoice.choose}
          onClose={() => setOpenTable(null)}
          onChargedQueued={(message) => {
            setOpenTable(null);
            if (message) setAmountNotice(message);
            startTx(() => router.refresh());
          }}
        />
      )}
    </div>
  );
}

/**
 * Chip del resumen. Los tintes translúcidos (`bg-bone/10`, `bg-ok/20`…)
 * heredan el texto claro de la pantalla; su rótulo va atenuado. Los chips
 * `solid` (fondo de color pleno: "pidió datáfono", "pidió efectivo") llevan el
 * rótulo a plena opacidad — atenuado sobre un color medio no llega a AA.
 */
function Stat({
  label,
  value,
  tint,
  solid = false,
}: {
  label: string;
  value: string;
  tint: string;
  solid?: boolean;
}) {
  return (
    <div className={"rounded-2xl px-4 py-2 " + tint}>
      <div
        className={
          "font-mono text-[9px] tracking-[0.18em] uppercase" +
          (solid ? "" : " opacity-70")
        }
      >
        {label}
      </div>
      <div className="font-display text-xl tabular">{value}</div>
    </div>
  );
}

const STATE_TINT: Record<TableState, string> = {
  free: "bg-bone/5 border-bone/10",
  occupied: "bg-terracotta/15 border-terracotta/40",
  partial: "bg-[#C98A2E]/20 border-[#C98A2E]/50",
  charging: "bg-bone text-ink border-bone",
  // Both "requested" states stand out from the rest — bright bone tile
  // with a thick coloured border so the cashier sees them across the room.
  terminal_requested: "bg-bone text-ink border-terracotta animate-pulse-soft",
  cash_requested: "bg-bone text-ink border-[#2E6B4C] animate-pulse-soft",
  paid: "bg-ok/15 border-ok/40",
};

// La mesa que ACABA DE PAGAR DESDE EL CELULAR (va de primera mientras dure
// el resalte del comercio): verde pleno, igual que en Mesas del admin.
const PHONE_PAID_TINT = "bg-ok text-bone border-ok shadow-md";

/**
 * Texto secundario de la tarjeta (código, rótulos, "pedido hace N min") según
 * su fondo. Contraste AA (≥ 4.5:1) en los tres casos:
 *   - `dark`  — tinte translúcido sobre el fondo oscuro de la pantalla: el
 *               texto claro heredado, atenuado.
 *   - `light` — tarjeta clara ("cobrando", "pidió datáfono/efectivo"): un tono
 *               oscuro SÓLIDO. Antes era el texto oscuro con opacidad: un gris
 *               tenue sobre el fondo claro, lo menos legible de la pantalla.
 *   - `solid` — verde pleno: texto claro a plena opacidad (atenuado sobre un
 *               color medio no llega a AA).
 */
type TileTone = "dark" | "light" | "solid";

const SUB_TEXT: Record<TileTone, string> = {
  dark: " opacity-70",
  light: " text-ink-3",
  solid: "",
};

const LIGHT_STATES: ReadonlySet<TableState> = new Set([
  "charging",
  "terminal_requested",
  "cash_requested",
]);

type Translator = ReturnType<typeof useTranslations>;

const STATE_LABEL_KEY: Record<TableState, string> = {
  free: "stateFree",
  occupied: "stateOccupied",
  partial: "statePartial",
  charging: "stateCharging",
  terminal_requested: "stateTerminalRequested",
  cash_requested: "stateCashRequested",
  paid: "statePaid",
};

function useStateLabel(table: TableCard): string {
  const t = useTranslations();
  return table.visualState === "empty"
    ? t("opTables.tileStateEmpty")
    : t(`opTerminal.${STATE_LABEL_KEY[table.state]}`);
}

function TableTile({
  t,
  now,
  highlight,
  showDetail,
  onOpenDetail,
  onOpen,
}: {
  t: TableCard;
  // Reloj de la grilla (useClock): un solo tick para todas las tarjetas.
  now: number;
  // Acaba de pagar desde el celular y sigue en su ventana de resalte.
  highlight: boolean;
  /** Icono «ver qué pagó» (ver `isPhonePaidDetailAvailable`). */
  showDetail: boolean;
  onOpenDetail: (target: PhonePaidDetailTarget, opener: HTMLElement) => void;
  onOpen: () => void;
}) {
  const tr = useTranslations("opTerminal");
  const disabled = t.state === "free";
  const stateLabel = useStateLabel(t);
  const isTerminalReq = t.state === "terminal_requested";
  const isCashReq = t.state === "cash_requested";
  const tone: TileTone = highlight
    ? "solid"
    : LIGHT_STATES.has(t.state)
      ? "light"
      : "dark";
  const sub = SUB_TEXT[tone];
  // Rótulo del estado. La tarjeta libre ya va atenuada entera (deshabilitada):
  // atenuar además su rótulo lo dejaba por debajo de AA.
  const stateText =
    tone === "dark" ? (disabled ? "" : " opacity-80") : SUB_TEXT[tone];
  const ringClass = isTerminalReq
    ? " ring-4 ring-terracotta/40 shadow-lg"
    : isCashReq
      ? " ring-4 ring-[#2E6B4C]/40 shadow-lg"
      : "";
  const requestedAmount =
    isTerminalReq
      ? t.pendingTerminalAmountCents
      : isCashReq
        ? t.pendingCashAmountCents
        : null;
  const requestedAt = isTerminalReq
    ? t.pendingTerminalRequestedAt
    : isCashReq
      ? t.pendingCashRequestedAt
      : null;
  // Cuenta abierta que se puede cobrar y no muestra ya "Cobrar $X" (las que
  // pidieron datáfono o efectivo lo dicen arriba): pie "Toca para cobrar".
  const showTapToCharge = t.charge.canCharge && requestedAmount == null;
  const tableLabel = tr("tableNumber", { number: t.number });
  return (
    <div className="relative">
    <button
      type="button"
      onClick={onOpen}
      disabled={disabled}
      className={
        "w-full h-full flex flex-col text-left rounded-2xl border-2 p-4 min-h-[140px] transition-[color,background-color,border-color,transform] enabled:cursor-pointer enabled:active:scale-[0.98] disabled:cursor-default disabled:opacity-60 " +
        // Con el icono, franja de 64 px abajo reservada para él: el total y
        // el rótulo «Pagó desde el celular» quedan siempre encima.
        (showDetail ? "pb-16 " : "") +
        (highlight ? PHONE_PAID_TINT : STATE_TINT[t.state]) +
        ringClass
      }
    >
      {/* `flex-wrap`: a dos columnas en el datáfono el aviso "pidió datáfono"
          no cabe al lado de "Mesa N"; baja a su propia línea en vez de
          salirse de la tarjeta. */}
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
        <div className="font-display text-2xl">
          {tr("tableNumber", { number: t.number })}
        </div>
        {isTerminalReq ? (
          <span className="font-mono text-[10px] tracking-wider uppercase bg-terracotta-2 text-bone px-2 py-0.5 rounded-full shrink-0">
            {tr("tileTerminalRequested")}
          </span>
        ) : isCashReq ? (
          <span className="font-mono text-[10px] tracking-wider uppercase bg-[#2E6B4C] text-bone px-2 py-0.5 rounded-full shrink-0">
            {tr("tileCashRequested")}
          </span>
        ) : (
          <div className={"font-mono text-[10px] tracking-wider uppercase" + stateText}>
            {stateLabel}
          </div>
        )}
      </div>
      {t.shortCode && (
        <div className={"font-mono text-[10px] tracking-wider mt-1" + sub} title={t.shortCode}>
          {displayOrderCode(t.shortCode)}
        </div>
      )}
      {t.state !== "free" && (
        <div className="mt-3">
          {t.state === "paid" ? (
            <>
              {highlight && t.paidAt && (
                <div className="text-[12px] font-semibold leading-tight mb-1">
                  <span aria-hidden>{"✓ "}</span>
                  {tr("tilePaidFromPhone", { ago: timeAgo(t.paidAt, tr, now) })}
                </div>
              )}
              <div className={"font-mono text-xs" + sub}>
                {tr("tileTotal", { amount: fmtCOP(t.subtotalCents) })}
              </div>
            </>
          ) : requestedAmount != null ? (
            <>
              <div className={"font-mono text-[10px] tracking-wider uppercase" + sub}>
                {tr("tileCharge")}
              </div>
              <div className="font-display text-2xl tabular">
                {fmtCOP(requestedAmount)}
              </div>
              {requestedAt && (
                <div className={"text-[11px] mt-0.5" + sub}>
                  {tr("tileRequestedAt", { ago: timeAgo(requestedAt, tr, now) })}
                </div>
              )}
            </>
          ) : (
            <>
              <div className={"font-mono text-[10px] tracking-wider uppercase" + sub}>
                {tr("tilePending")}
              </div>
              <div className="font-display text-2xl tabular">
                {fmtCOP(t.outstandingCents)}
              </div>
              {t.paidCents > 0 && (
                <div className={"text-[11px] mt-0.5" + sub}>
                  {tr("tileAlreadyPaid", { amount: fmtCOP(t.paidCents) })}
                </div>
              )}
            </>
          )}
        </div>
      )}
      {showTapToCharge && (
        <div className="mt-auto pt-3 flex items-center justify-between gap-2 text-[12px] font-medium">
          <span>{tr("tileTapToCharge")}</span>
          <span aria-hidden className="text-base leading-none">
            {"›"}
          </span>
        </div>
      )}
    </button>
    {showDetail && t.orderId && (
      <PhonePaidDetailButton
        tableId={t.tableId}
        className="absolute bottom-3 left-3"
        variant="terminal"
        onOpen={(opener) =>
          onOpenDetail({ tableId: t.tableId, orderId: t.orderId!, tableLabel }, opener)
        }
      />
    )}
    </div>
  );
}

/**
 * "hace N min". En la grilla se pasa el `now` del reloj compartido (el texto
 * avanza con el tick y coincide con lo que renderizó el servidor); la ficha,
 * que se abre por un toque, usa la hora del momento.
 */
function timeAgo(iso: string, tr: Translator, now: number = Date.now()): string {
  const ms = now - new Date(iso).getTime();
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return tr("agoNow");
  if (mins < 60) return tr("agoMinutes", { mins });
  return tr("agoHours", { hours: Math.floor(mins / 60) });
}

function DetailSheet({
  tenantSlug,
  table,
  devices,
  chosenDevice,
  onChooseDevice,
  onClose,
  onChargedQueued,
}: {
  tenantSlug: string;
  table: TableCard;
  devices: { id: string; label: string }[];
  chosenDevice: { id: string; label: string } | null;
  onChooseDevice: (deviceId: string) => void;
  onClose: () => void;
  /** `message`: qué pasó con el monto si el datáfono aprobó otro. */
  onChargedQueued: (message?: string) => void;
}) {
  const tr = useTranslations("opTerminal");
  const tAttempt = useTranslations("terminalAttempt");
  const stateLabel = useStateLabel(table);
  const apiError = useApiError();
  const [busyPaymentId, setBusyPaymentId] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // Per-payment "settling cash" inline form state. Cash payments don't have
  // a remote terminal to push to — the cashier confirms the bills received
  // and we settle locally via /api/operator/payments/[id]/settle-cash.
  const [cashFormFor, setCashFormFor] = useState<string | null>(null);

  async function chargeTerminal(paymentId: string) {
    const device = chosenDevice;
    if (!device) {
      setErr(devices.length === 0 ? tr("noTerminalRegistered") : tr("pickTerminalFirst"));
      return;
    }
    setBusyPaymentId(paymentId);
    setErr(null);
    const res = await fetch(`/api/tenant/${tenantSlug}/terminal/charge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ paymentId, deviceId: device.id }),
    });
    setBusyPaymentId(null);
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      // Códigos conocidos (p. ej. Kushki rechazó la solicitud por validación)
      // van traducidos, con el detalle de Kushki.
      setErr(apiError(j, j.error ?? tr("sendToTerminalFailed")));
      return;
    }
    const j = await res.json().catch(() => ({}));
    onChargedQueued(
      terminalChargeOutcomeText(j, tr("tableNumber", { number: table.number }), tAttempt, fmtCOP) ?? undefined,
    );
  }

  async function settleCash(
    paymentId: string,
    cashReceivedCents: number,
    changeGivenCents: number,
  ) {
    setBusyPaymentId(paymentId);
    setErr(null);
    const res = await fetch(
      `/api/operator/payments/${paymentId}/settle-cash`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cashReceivedCents, changeGivenCents }),
      },
    );
    setBusyPaymentId(null);
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      setErr(j.error ?? tr("confirmCashFailed"));
      return;
    }
    setCashFormFor(null);
    onChargedQueued();
  }

  return (
    <div
      className="fixed inset-0 z-40 bg-ink/70 flex items-end md:items-center justify-center"
      // El detalle es de consulta y cierra al tocar afuera; con el cobro en
      // efectivo abierto NO, porque un clic perdido borraba lo digitado.
      onClick={() => {
        if (cashFormFor === null) onClose();
      }}
    >
      <div
        className="w-full md:max-w-lg bg-bone text-ink rounded-t-3xl md:rounded-3xl max-h-[90dvh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={scrollDialogStickyHeaderNestedBoneCenter}>
          <div>
            <div className="font-mono text-[10px] tracking-wider uppercase text-muted">
              {stateLabel}
              {table.shortCode ? tr("guestSuffix", { name: displayOrderCode(table.shortCode) }) : ""}
            </div>
            <div className="font-display text-xl">
              {tr("tableNumber", { number: table.number })}
            </div>
          </div>
          <button onClick={onClose} className="text-muted text-sm">
            {tr("close")}
          </button>
        </div>

        <div className="p-5 space-y-4">
          {table.state === "paid" ? (
            <div className="rounded-xl border border-ok/30 bg-ok/10 p-4 text-ok">
              <div className="font-display text-lg">{tr("paid")}</div>
              <div className="text-sm mt-1">
                {tr("sheetTotal", { amount: fmtCOP(table.subtotalCents) })}
              </div>
              {table.approvedSummaries.map((p) =>
                p.amount ? <TerminalAmountNote key={p.id} amount={p.amount} tone="inherit" className="mt-2" /> : null,
              )}
            </div>
          ) : (
            <>
              {/* Pending payments list — one row per outstanding request.
                  Cash and terminal each get their own action. */}
              {table.pendingPayments.length > 0 && (
                <div className="space-y-2">
                  <div className="font-mono text-[10px] tracking-wider uppercase text-muted">
                    {tr("pendingPayments")}
                  </div>
                  {table.pendingPayments.map((p) => {
                    // p.amountCents YA incluye la propina (convención
                    // Payment.amountCents = TOTAL). No sumar tipCents.
                    const total = p.amountCents;
                    const isTerminal = p.method === "kushki_card_terminal";
                    const isCash = isCashMethod(p.method);
                    // Ya está en el datáfono: se espera su resultado (el
                    // botón de enviarlo de nuevo sólo rebotaría).
                    const canPush = isTerminal && !p.inFlight;
                    return (
                      <div
                        key={p.id}
                        className={
                          "rounded-xl border-2 p-3 " +
                          (isTerminal
                            ? "border-terracotta bg-terracotta/10"
                            : isCash
                              ? "border-[#2E6B4C] bg-[#2E6B4C]/10"
                              : "border-hairline bg-paper")
                        }
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="text-lg" aria-hidden>
                              {isTerminal ? "📱" : isCash ? "💵" : "💳"}
                            </span>
                            <div>
                              <div className="font-medium text-sm">
                                {humanMethod(p.method, tr)}
                              </div>
                              <div className="text-[11px] text-ink-3">
                                {p.tipCents > 0
                                  ? tr("requestedAtTip", {
                                      ago: timeAgo(p.createdAt, tr),
                                      tip: fmtCOP(p.tipCents),
                                    })
                                  : tr("requestedAtNoTip", {
                                      ago: timeAgo(p.createdAt, tr),
                                    })}
                              </div>
                            </div>
                          </div>
                          <div className="font-display text-2xl tabular">
                            {fmtCOP(total)}
                          </div>
                        </div>

                        {isCash &&
                          p.cashTenderCents != null &&
                          p.cashTenderCents >= total && (
                            <div className="mt-2 rounded-lg border border-[#7F5A1F]/40 bg-[#C98A2E]/15 p-2 text-[12px]">
                              <div className="font-medium text-[#7F5A1F]">
                                {tr("willPayWith", {
                                  amount: fmtCOP(p.cashTenderCents),
                                })}
                              </div>
                              {p.cashTenderCents > total && (
                                <div className="text-ink-3 mt-0.5">
                                  {tr.rich("takesChange", {
                                    amount: fmtCOP(p.cashTenderCents - total),
                                    b: (chunks) => (
                                      <span className="font-mono tabular font-semibold">
                                        {chunks}
                                      </span>
                                    ),
                                  })}
                                </div>
                              )}
                            </div>
                          )}

                        {isTerminal && p.inFlight && (
                          p.amountMismatch ? (
                            // Kushki aprobó otro monto: no es "esperando", es
                            // «monto cobrado distinto» y lo resuelve un administrador.
                            <div className="mt-3 space-y-1">
                              <div className="text-[13px] font-medium text-danger">{tAttempt("amountMismatchKicker")}</div>
                              <TerminalAmountNote amount={p.amountMismatch} />
                            </div>
                          ) : (
                            <div className="mt-3 text-[13px] font-medium text-ink-2">
                              {tr("sentToTerminalWaiting")}
                            </div>
                          )
                        )}
                        {canPush && (
                          <div className="mt-3">
                            <TerminalPicker
                              variant="pay"
                              devices={devices}
                              selectedId={chosenDevice?.id ?? null}
                              onChoose={onChooseDevice}
                              disabled={!!busyPaymentId}
                            />
                          </div>
                        )}
                        {canPush && (
                          <button
                            type="button"
                            onClick={() => chargeTerminal(p.id)}
                            disabled={!!busyPaymentId || (devices.length > 1 && !chosenDevice)}
                            className="mt-3 w-full h-11 rounded-full bg-terracotta text-bone font-medium disabled:opacity-60"
                          >
                            {busyPaymentId === p.id
                              ? tr("sendingToTerminal")
                              : tr("chargeWithTerminal", {
                                  amount: fmtCOP(total),
                                })}
                          </button>
                        )}

                        {isCash && cashFormFor !== p.id && (
                          <button
                            type="button"
                            onClick={() => setCashFormFor(p.id)}
                            disabled={!!busyPaymentId}
                            className="mt-3 w-full h-11 rounded-full bg-[#2E6B4C] text-bone font-medium disabled:opacity-60"
                          >
                            {tr("confirmCashReceived")}
                          </button>
                        )}
                        {isCash && cashFormFor === p.id && (
                          <CashConfirmForm
                            owedCents={total}
                            tenderCents={p.cashTenderCents}
                            busy={busyPaymentId === p.id}
                            onCancel={() => setCashFormFor(null)}
                            onConfirm={(received, change) =>
                              settleCash(p.id, received, change)
                            }
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Always-visible bill totals */}
              <div className="rounded-xl border border-hairline bg-paper p-4">
                <div className="font-mono text-[10px] tracking-wider uppercase text-muted">
                  {tr("outstandingOnBill")}
                </div>
                <div className="font-display text-3xl tabular">
                  {fmtCOP(table.outstandingCents)}
                </div>
                <div className="text-xs text-muted mt-1">
                  {tr("billTotalPaid", {
                    total: fmtCOP(table.subtotalCents),
                    paid: fmtCOP(table.paidCents),
                  })}
                </div>
              </div>

              {/* «Cobrar»: empieza el cobro de la cuenta con el MISMO checkout
                  del mesero y del administrador (/terminal/cobrar → PayFlow).
                  Con una solicitud pendiente arriba (el comensal o un mesero
                  pidió datáfono o efectivo), ésa sigue siendo la vía directa
                  y esto queda como "cobrar de otra forma". */}
              <ChargeAction
                table={table}
                hasRequestAbove={table.pendingPayments.length > 0}
              />

              {/* Order summary — what's on the table. Grouped by guest
                  when names exist, so split-bill is visible at a glance. */}
              {table.items.length > 0 && (
                <div>
                  <div className="font-mono text-[10px] tracking-wider uppercase text-muted mb-1">
                    {tr("orderHeading")}
                  </div>
                  {table.guestGroups.length > 1 ? (
                    <div className="space-y-2">
                      {table.guestGroups.map((g) => (
                        <div
                          key={g.name}
                          className="rounded-lg border border-hairline bg-paper p-3"
                        >
                          <div className="flex items-center justify-between">
                            <div className="flex items-center gap-2">
                              <span className="w-6 h-6 rounded-full bg-terracotta text-bone font-display text-xs inline-flex items-center justify-center">
                                {g.name.charAt(0).toUpperCase()}
                              </span>
                              <div className="font-medium text-sm">{g.name}</div>
                            </div>
                            <div className="font-mono tabular text-sm">
                              {fmtCOP(g.subtotalCents)}
                            </div>
                          </div>
                          <ul className="mt-2 space-y-0.5 text-[12px] text-ink-3">
                            {g.items.map((i) => (
                              <li
                                key={i.id}
                                className="flex justify-between gap-2"
                              >
                                <span className="truncate">
                                  {tr("lineItem", { qty: i.qty, name: i.name })}
                                </span>
                                <span className="font-mono tabular shrink-0">
                                  {fmtCOP(i.priceCents * i.qty)}
                                </span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <ul className="rounded-lg border border-hairline bg-paper divide-y divide-hairline">
                      {table.items.map((i) => (
                        <li
                          key={i.id}
                          className="flex justify-between gap-2 px-3 py-2 text-sm"
                        >
                          <span className="truncate">
                            {tr("lineItem", { qty: i.qty, name: i.name })}
                            {i.guestName && (
                              <span className="text-terracotta ml-1 text-[11px]">
                                {tr("guestSuffix", { name: i.guestName })}
                              </span>
                            )}
                          </span>
                          <span className="font-mono tabular shrink-0">
                            {fmtCOP(i.priceCents * i.qty)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {table.approvedSummaries.length > 0 && (
                <div>
                  <div className="font-mono text-[10px] tracking-wider uppercase text-muted mb-1">
                    {tr("previousPayments")}
                  </div>
                  <ul className="space-y-1 text-sm">
                    {table.approvedSummaries.map((p) => (
                      <li
                        key={p.id}
                        className="bg-paper border border-hairline rounded-lg px-3 py-2"
                      >
                        <div className="flex justify-between gap-2">
                          <span className="truncate">
                            {p.tipCents > 0
                              ? tr("previousPaymentTip", {
                                  method: humanMethod(p.method, tr),
                                  tip: fmtCOP(p.tipCents),
                                })
                              : humanMethod(p.method, tr)}
                          </span>
                          <span className="font-mono tabular">
                            {fmtCOP(p.amountCents)}
                          </span>
                        </div>
                        {p.amount && <TerminalAmountNote amount={p.amount} className="mt-1" />}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {err && (
                <div className="text-danger text-sm text-center">{err}</div>
              )}
            </>
          )}
          <TerminalPrintActions
            orderId={table.orderId}
            invoiceId={table.invoiceId}
            canPrebill={table.state !== "paid" && table.items.length > 0}
          />
        </div>
      </div>
    </div>
  );
}

/**
 * Botón «Cobrar» de la ficha, o el motivo por el que no se puede (pagada, un
 * cobro ya enviado al datáfono o un pago en línea en curso que se lleva el
 * saldo). Ver src/lib/tables/terminalCharge.ts.
 */
function ChargeAction({
  table,
  hasRequestAbove,
}: {
  table: TableCard;
  hasRequestAbove: boolean;
}) {
  const tr = useTranslations("opTerminal");
  const { canCharge, block, inFlight } = table.charge;
  if (!table.orderId || block === "paid" || block === "nothing_outstanding") return null;

  if (!canCharge) {
    return (
      <div
        role="status"
        className="rounded-xl border border-[#C98A2E]/40 bg-[#C98A2E]/15 p-3 text-[13px] text-[#7F5A1F]"
      >
        {tr(block === "terminal_in_flight" ? "chargeBlockedTerminal" : "chargeBlockedOnline", {
          amount: fmtCOP(inFlight?.amountCents ?? 0),
        })}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <Link
        href={`/terminal/cobrar/${table.orderId}`}
        prefetch={false}
        className={
          "w-full h-12 rounded-full font-medium inline-flex items-center justify-center " +
          (hasRequestAbove
            ? "border-2 border-ink text-ink bg-transparent"
            : "bg-ink text-bone")
        }
      >
        {hasRequestAbove ? tr("chargeOtherWay") : tr("chargeCta")}
      </Link>
      {inFlight && (
        <div className="text-xs text-ink-3 text-center">
          {tr("chargeRestInFlight", { amount: fmtCOP(inFlight.amountCents) })}
        </div>
      )}
      {!hasRequestAbove && !inFlight && (
        <div className="text-xs text-ink-3 text-center">{tr("noPaymentRequestedYet")}</div>
      )}
    </div>
  );
}

function CashConfirmForm({
  owedCents,
  tenderCents,
  busy,
  onCancel,
  onConfirm,
}: {
  owedCents: number;
  tenderCents: number | null;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (cashReceivedCents: number, changeGivenCents: number) => void;
}) {
  const tr = useTranslations("opTerminal");
  // Prefill from the diner's declared tender if available, falling back to
  // the exact owed amount. Devuelta auto-suggests; operator can override.
  const initialReceived =
    tenderCents != null && tenderCents >= owedCents ? tenderCents : owedCents;
  const [received, setReceived] = useState<number>(initialReceived);
  const [change, setChange] = useState<number>(
    Math.max(0, initialReceived - owedCents),
  );
  // Suggested change updates automatically when "recibido" changes.
  // Operator can override the change field if they round it.
  const suggestedChange = Math.max(0, received - owedCents);
  const effectiveChange = change > 0 ? change : suggestedChange;
  const tipImplied = Math.max(0, received - owedCents - effectiveChange);
  const valid = received >= owedCents && effectiveChange >= 0 && effectiveChange <= received;

  return (
    <div className="mt-3 space-y-2">
      <div className="grid grid-cols-2 gap-2">
        <label className="block">
          <span className="font-mono text-[9px] tracking-wider uppercase text-muted">
            {tr("cashReceivedLabel")}
          </span>
          <MoneyInput
            value={received}
            onChange={(raw) => setReceived(parseInt(raw, 10) || 0)}
            className="mt-1 w-full h-10 px-2 rounded-lg border border-hairline bg-paper text-sm font-mono tabular focus:outline-none focus:border-[#2E6B4C]"
          />
        </label>
        <label className="block">
          <span className="font-mono text-[9px] tracking-wider uppercase text-muted">
            {tr("cashChangeLabel")}
          </span>
          <MoneyInput
            value={change}
            placeholder={String(suggestedChange)}
            onChange={(raw) => setChange(parseInt(raw, 10) || 0)}
            className="mt-1 w-full h-10 px-2 rounded-lg border border-hairline bg-paper text-sm font-mono tabular focus:outline-none focus:border-[#2E6B4C]"
          />
        </label>
      </div>
      <div className="text-[11px] text-ink-3">
        {tipImplied > 0
          ? tr("impliedTip", { amount: fmtCOP(tipImplied) })
          : tr("noTip")}
      </div>
      <div className="flex gap-2">
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          className="h-10 px-4 rounded-full border border-hairline text-sm text-ink-3 disabled:opacity-50"
        >
          {tr("back")}
        </button>
        <button
          type="button"
          onClick={() => onConfirm(received, effectiveChange)}
          disabled={busy || !valid}
          className="flex-1 h-10 rounded-full bg-[#2E6B4C] text-bone text-sm font-medium disabled:opacity-50"
        >
          {busy ? tr("confirming") : tr("confirm")}
        </button>
      </div>
    </div>
  );
}

function humanMethod(m: string, tr: Translator): string {
  switch (m) {
    case "kushki_apple_pay":
      return tr("methodApplePay");
    case "kushki_card":
      return tr("methodCard");
    case "kushki_card_terminal":
      return tr("methodCardTerminal");
    case "external_terminal":
      return tr("methodExternalTerminal");
    case "kushki_pse":
      return tr("methodPse");
    case "kushki_bre_b":
      return tr("methodBreB");
    // Efectivo: el actual (cash) y el histórico (demo_cash).
    case "cash":
    case "demo_cash":
      return tr("methodCash");
    case "demo_card":
      return tr("methodDemoCard");
    case "wompi_nequi":
      return tr("methodNequi");
    default:
      return m;
  }
}
