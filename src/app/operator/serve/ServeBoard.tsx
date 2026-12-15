"use client";

import { displayOrderCode } from "@/lib/orderCode";
import { groupsPerOrder, orderPlace, orderPlaceLabel } from "@/lib/orders/orderPlace";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { scrollDialogStickyHeaderOpSpaceYCenter } from "@/components/ui/scrollDialogStickyHeader";
import { fmtCOP } from "@/lib/format";
import { terminalChargeOutcomeText } from "@/components/payments/TerminalAmountNote";
import { useVisibleEventSource } from "@/lib/useVisibleEventSource";
import { useBatchedRefresh } from "@/lib/useBatchedRefresh";
import { isRefreshMessage } from "@/lib/liveRefresh";
import { InvoiceRequestPanel } from "@/app/t/[slug]/pay/[orderId]/done/InvoiceRequestPanel";
import type { StaffPrintAccess } from "@/lib/print/staffPrint";
import { PlacedByLine } from "@/components/PlacedByLine";
import { CashSettleModal } from "@/components/payments/CashSettleModal";
import { useApiError } from "@/lib/useApiError";
import {
  TerminalAttemptActions,
  useTerminalAttemptState,
} from "@/components/payments/TerminalAttemptActions";
import type { TerminalAttemptView } from "@/lib/payments/terminalAttempt";
import { TerminalPicker, useTerminalChoice } from "@/components/payments/TerminalPicker";
import { BreBPendingCard } from "@/components/payments/BreBPendingCard";
import type { PendingPaymentView } from "@/components/payments/PendingPaymentNotice";
import { usePaymentMethodLabel } from "@/lib/usePaymentMethodLabel";

type InvoiceAfterSettle = { orderId: string; paid: boolean; invoiceId: string | null };

type CategoryKind = "starter" | "main" | "side" | "drink" | "dessert" | "other";

type Station = "kitchen" | "bar" | "counter";

type Item = {
  id: string;
  qty: number;
  name: string;
  modifiers: string[];
  notes: string | null;
  guestName: string | null;
  kitchenStatus: "placed" | "in_kitchen" | "ready";
  categoryKind: CategoryKind;
  station: Station;
  servedAt: string | null;
};

type Round = {
  id: string;
  seq: number;
  readyAt: string | null;
  // Quién montó la ronda cuando fue el personal; null = el comensal.
  placedByName: string | null;
  placedByRole: string | null;
  order: {
    id: string;
    shortCode: string;
    tableNumber: number;
    /** `Table.kind`: la fila oculta del POS no es una mesa del salón. */
    tableKind?: string | null;
    servingMode: "asReady" | "together";
    orderType: "dineIn" | "pickup";
    pickupName: string | null;
    /** Nombre con el que se llama al cliente (POS de mostrador). */
    customerName?: string | null;
    etaMinutes: number | null;
    readyEta: string | null;
  };
  items: Item[];
};

type CashPending = {
  id: string;
  amountCents: number;
  tipCents: number;
  // What the diner said they'd pay with (null if they skipped the prompt).
  cashTenderCents: number | null;
  createdAt: string;
  order: {
    id: string;
    shortCode: string;
    tableNumber: number;
    /** Lugar de la cuenta: una fila oculta nunca es «Mesa -1000». */
    tableKind?: string | null;
    orderType?: string | null;
    pickupName?: string | null;
    customerName?: string | null;
  };
};

type WaiterCall = {
  // `order`: legacy/active-order call (id = orderId).
  // `table`: pre-orden call (id = "table:<tableId>" para discriminar
  // el ack — el handler ackWaiter extrae el tableId y pega al
  // endpoint correspondiente).
  id: string;
  shortCode: string;
  tableNumber: number;
  calledAt: string;
  scope?: "order" | "table";
};

type CancelledPending = {
  id: string;
  seq: number;
  cancelledAt: string | null;
  reason: string;
  order: {
    id: string;
    shortCode: string;
    tableNumber: number;
    tableKind?: string | null;
    orderType: "dineIn" | "pickup";
    pickupName: string | null;
    customerName?: string | null;
  };
  items: { id: string; qty: number; name: string }[];
};

type TerminalPending = {
  id: string;
  // Distingue Smart POS Kushki (push cloud) vs datáfono externo del
  // comercio (cobro manual desde POS físico propio). Cambia la UX
  // del card: Kushki tiene botón "Enviar al datáfono", externo
  // tiene botones "Aprobado / Rechazado" porque el mesero ya cobró
  // físicamente y sólo reporta el resultado.
  method: "kushki_card_terminal" | "external_terminal";
  amountCents: number;
  tipCents: number;
  createdAt: string;
  // Kushki: `true` = sólo se pidió, todavía no se envió al equipo (se puede
  // cancelar); `false` = ya está en el datáfono, esperando su resultado.
  replaceable: boolean;
  // Kushki enviado: cuándo (ISO), para habilitar la resolución manual.
  pushedAt: string | null;
  // Kushki enviado: en curso / el datáfono contestó que no / sin respuesta.
  terminalAttempt: TerminalAttemptView | null;
  order: {
    id: string;
    shortCode: string;
    tableNumber: number;
    /** Lugar de la cuenta: una fila oculta nunca es «Mesa -1000». */
    tableKind?: string | null;
    orderType?: string | null;
    pickupName?: string | null;
    customerName?: string | null;
  };
};

/** Un cobro Bre-B en curso, con la cuenta a la que pertenece. */
type BreBPending = PendingPaymentView & {
  order: { id: string; shortCode: string; tableNumber: number };
};

/**
 * Rótulo de una cuenta que NO vive en una mesa del salón (recogida,
 * tiquete de caja, factura manual). Devuelve null para una mesa física,
 * que cada tarjeta sigue rotulando con su propia clave —unas llevan el
 * código, otras la ronda—. Así ninguna vuelve a interpolar un número de
 * mesa que puede ser negativo.
 */
function useHiddenPlaceLabel() {
  const tPlace = useTranslations("orderPlace");
  return (order: {
    shortCode: string;
    tableNumber: number;
    tableKind?: string | null;
    orderType?: string | null;
    pickupName?: string | null;
    customerName?: string | null;
  }): string | null => {
    const place = orderPlace(order);
    if (place.kind === "table") return null;
    const { key, values } = orderPlaceLabel(place);
    return tPlace(key as Parameters<typeof tPlace>[0], values);
  };
}

export function ServeBoard({
  tenantSlug,
  serviceMode,
  rounds,
  cashPending,
  waiterCalls,
  cancelledPending,
  terminalPending,
  breBPending = [],
  devices,
  chargeLocked,
  canResolveTerminal = false,
  staffPrint = null,
}: {
  tenantSlug: string;
  serviceMode: "table" | "counter";
  rounds: Round[];
  cashPending: CashPending[];
  waiterCalls: WaiterCall[];
  cancelledPending: CancelledPending[];
  terminalPending: TerminalPending[];
  // Bre-B en curso que le toca al equipo: el QR abierto en un dispositivo del
  // staff, o uno que quedó sin confirmar. Mismas reglas que el datáfono
  // enviado: bloquea cobrar esa parte por otro medio hasta resolverse.
  breBPending?: BreBPending[];
  // Datáfonos Kushki del comercio a los que se puede mandar un cobro (ver
  // usableTerminalDevices). Con varios, quien cobra elige a cuál.
  devices: { id: string; label: string }[];
  // "Solo el administrador cobra" activo y quien mira es un mesero:
  // escondemos TODAS las acciones de cobro del Salón (efectivo y
  // datáfono). El servidor las bloquea igual — esto evita que el mesero
  // las intente y choque contra un 403.
  chargeLocked: boolean;
  /** Quien mira es administrador (nunca el mesero): "Resolver cobro" del datáfono. */
  canResolveTerminal?: boolean;
  /** Quien mira es staff: "Imprimir factura" sale por el agente. */
  staffPrint?: StaffPrintAccess | null;
}) {
  const tr = useTranslations("serve");
  const methodLabel = usePaymentMethodLabel();
  const router = useRouter();
  const [, startTx] = useTransition();
  // A qué datáfono va el cobro: el único, o el último elegido en este
  // aparato (compartido por todas las tarjetas del Salón).
  const terminalChoice = useTerminalChoice(devices, tenantSlug);
  const [pendingServed, setPendingServed] = useState<Set<string>>(new Set());
  const [settlingId, setSettlingId] = useState<string | null>(null);
  // Tras confirmar un cobro con datáfono del comercio en Salón, ofrecer la
  // factura (igual que en efectivo/Kushki, que caen en la pantalla de listo).
  const [invoiceAfterSettle, setInvoiceAfterSettle] = useState<InvoiceAfterSettle | null>(null);
  const [ackingId, setAckingId] = useState<string | null>(null);
  // Resultado de un cobro del datáfono que la tarjeta ya no puede mostrar
  // (el pago se declina y la tarjeta desaparece): «Mesa 4 · Se canceló en
  // el datáfono…».
  const [terminalOutcome, setTerminalOutcome] = useState<string | null>(null);

  const refreshBoard = useBatchedRefresh(
    () => startTx(() => {
      setPendingServed(new Set());
      router.refresh();
    }),
    tenantSlug,
  );
  useVisibleEventSource(
    `/api/tenant/${tenantSlug}/events`,
    (es) =>
      es.addEventListener("message", (ev) => {
        if (!isRefreshMessage(ev.data)) return;
        try {
          const data = JSON.parse(ev.data);
          if (data.type === "order.ready") {
            try {
              navigator.vibrate?.([120, 60, 120]);
            } catch {}
          }
          if (data.type === "order.cash_requested") {
            try {
              navigator.vibrate?.([80, 40, 80, 40, 80]);
            } catch {}
          }
          if (data.type === "order.waiter_called") {
            try {
              navigator.vibrate?.([160, 60, 160]);
            } catch {}
          }
          if (data.type === "order.round_cancelled") {
            // Distinct buzz pattern so the waiter feels "go tell the table"
            // even without looking at the screen.
            try {
              navigator.vibrate?.([200, 80, 200, 80, 200]);
            } catch {}
          }
          if (data.type === "order.terminal_requested") {
            // Same urgency as a cash request — the cashier/operator needs
            // to grab the datáfono and head to the table.
            try {
              navigator.vibrate?.([150, 50, 150, 50, 150]);
            } catch {}
          }
        } catch {}
        refreshBoard();
      }),
    refreshBoard,
  );

  async function serveItems(items: Item[]) {
    const pending = items.filter(
      (i) => !i.servedAt && !pendingServed.has(i.id),
    );
    if (!pending.length) return;
    setPendingServed((p) => {
      const next = new Set(p);
      for (const i of pending) next.add(i.id);
      return next;
    });
    // Secuencial, no Promise.all. La PATCH server-side abre una
    // transacción que lee siblings para decidir si el round entero
    // queda "served". Si dos PATCHes corren en paralelo, ambas leen
    // los siblings de la otra todavía con servedAt=null, ambas
    // calculan allServed=false, y el round queda zombie en "ready"
    // aunque los dos items quedan marcados servidos. Serializar
    // garantiza que la última PATCH ve a las anteriores ya commited.
    for (const i of pending) {
      await fetch(`/api/operator/order-items/${i.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ served: true }),
      });
    }
    startTx(() => router.refresh());
  }

  // In "table" mode we bundle every open round for a table into one card so
  // the waiter sees "all of mesa 3" at a glance. In "counter" mode every
  // physical order is independent (no shared bill, no waiter walking to a
  // seat), so we group by order instead.
  //
  // Una fila OCULTA (recogida, tiquete de caja, factura manual) tampoco es
  // una mesa: agrupa por CUENTA, porque la fila compartida amontonaría
  // todos los pedidos del día bajo un mismo rótulo. La regla única de qué
  // es cada cuenta vive en src/lib/orders/orderPlace.ts.
  const hiddenPlaceLabel = useHiddenPlaceLabel();
  const placeOf = (r: Round) =>
    orderPlace({
      tableNumber: r.order.tableNumber,
      tableKind: r.order.tableKind,
      orderType: r.order.orderType,
      customerName: r.order.customerName,
      pickupName: r.order.pickupName,
      shortCode: r.order.shortCode,
    });
  const groupKey = (r: Round) =>
    groupsPerOrder(placeOf(r)) || serviceMode === "counter"
      ? r.order.id
      : String(r.order.tableNumber);
  /**
   * El rótulo grande de la tarjeta. Con nombre (el que capturó la caja, o
   * el de la recogida) va el NOMBRE: es lo que el mesero llama en voz alta.
   * Sin nombre, el código corto. Una mesa del salón sigue como estaba.
   */
  const groupHeading = (r: Round): { label: string; sublabel: string | null } => {
    const place = placeOf(r);
    if (place.kind === "table") {
      return {
        label:
          serviceMode === "counter"
            ? tr("orderLabel", { code: displayOrderCode(r.order.shortCode) })
            : tr("tableLabel", { number: place.number }),
        sublabel: null,
      };
    }
    // Recogida queda EXACTAMENTE como estaba ("Pickup · Ana", sin
    // segunda línea): este PR sólo agrega el titular de la venta de caja.
    if (place.kind === "pickup") {
      return { label: tr("pickupLabel", { name: place.call.name }), sublabel: null };
    }
    return {
      label: place.call.name,
      sublabel: tr("counterMeta", { code: displayOrderCode(r.order.shortCode) }),
    };
  };

  const byGroup = new Map<
    string,
    { key: string; label: string; sublabel: string | null; sort: number; rounds: Round[] }
  >();
  for (const r of rounds) {
    const key = groupKey(r);
    const entry = byGroup.get(key);
    if (entry) {
      entry.rounds.push(r);
    } else {
      const heading = groupHeading(r);
      byGroup.set(key, {
        key,
        label: heading.label,
        sublabel: heading.sublabel,
        sort:
          groupsPerOrder(placeOf(r)) || serviceMode === "counter"
            ? new Date(r.readyAt ?? 0).getTime()
            : r.order.tableNumber,
        rounds: [r],
      });
    }
  }
  const groups = Array.from(byGroup.values()).sort((a, b) => a.sort - b.sort);

  const totalReady = rounds.reduce(
    (s, r) =>
      s +
      r.items.filter(
        (i) =>
          i.kitchenStatus === "ready" &&
          !i.servedAt &&
          !pendingServed.has(i.id),
      ).length,
    0,
  );

  const settling = cashPending.find((c) => c.id === settlingId) ?? null;

  async function ackWaiter(callId: string) {
    setAckingId(callId);
    // callId puede ser "<orderId>" o "table:<tableId>" — discriminamos
    // para pegarle al endpoint correcto.
    const isTable = callId.startsWith("table:");
    const url = isTable
      ? `/api/operator/tables/${callId.slice("table:".length)}/ack-waiter`
      : `/api/operator/orders/${callId}/ack-waiter`;
    await fetch(url, { method: "POST" });
    setAckingId(null);
    startTx(() => router.refresh());
  }

  const [chargingPaymentId, setChargingPaymentId] = useState<string | null>(
    null,
  );

  const [ackingCancelId, setAckingCancelId] = useState<string | null>(null);
  async function ackCancellation(roundId: string) {
    setAckingCancelId(roundId);
    await fetch(`/api/operator/rounds/${roundId}/ack-cancellation`, {
      method: "POST",
    });
    setAckingCancelId(null);
    startTx(() => router.refresh());
  }

  if (
    groups.length === 0 &&
    cashPending.length === 0 &&
    terminalPending.length === 0 &&
    breBPending.length === 0 &&
    waiterCalls.length === 0 &&
    cancelledPending.length === 0
  ) {
    return (
      <div className="p-10 text-center">
        <div className="font-display text-3xl mb-1">
          {tr("allDeliveredTitle")}
        </div>
        <div className="text-sm text-op-muted">{tr("allDeliveredBody")}</div>
      </div>
    );
  }

  return (
    <div className="p-4 sm:p-6 max-w-6xl mx-auto w-full">
      {/* En el celular el resumen va debajo del título: en la misma línea
          quedaba pegado («Salón1 llamada · …»). En sm+ comparten fila. */}
      <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between mb-4">
        <div className="font-display text-3xl">{tr("title")}</div>
        <div className="font-mono text-xs text-op-muted">
          {waiterCalls.length > 0 && (
            <>
              {tr("summaryCalls", { count: waiterCalls.length })}
              {tr("sep")}
            </>
          )}
          {terminalPending.length > 0 && (
            <>
              {tr("summaryTerminals", { count: terminalPending.length })}
              {tr("sep")}
            </>
          )}
          {cashPending.length > 0 && (
            <>
              {tr("summaryCash", { count: cashPending.length })}
              {tr("sep")}
            </>
          )}
          {tr("summaryReady", { count: totalReady })}
          {tr("sep")}
          {serviceMode === "counter"
            ? tr("summaryOrders", { count: groups.length })
            : tr("summaryTables", { count: groups.length })}
        </div>
      </div>

      {cancelledPending.length > 0 && (
        <section className="mb-6">
          <div className="font-mono text-[10px] tracking-[0.16em] uppercase text-danger mb-2">
            {tr("cancelledHeading")}
          </div>
          <ul className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
            {cancelledPending.map((c) => (
              <CancelledCard
                key={c.id}
                cancelled={c}
                serviceMode={serviceMode}
                busy={ackingCancelId === c.id}
                onAck={() => ackCancellation(c.id)}
              />
            ))}
          </ul>
        </section>
      )}

      {waiterCalls.length > 0 && (
        <section className="mb-6">
          <div className="font-mono text-[10px] tracking-[0.16em] uppercase text-terracotta mb-2">
            {tr("callsHeading")}
          </div>
          <ul className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
            {waiterCalls.map((w) => (
              <WaiterCallCard
                key={w.id}
                call={w}
                serviceMode={serviceMode}
                busy={ackingId === w.id}
                onAck={() => ackWaiter(w.id)}
              />
            ))}
          </ul>
        </section>
      )}

      {terminalOutcome && (
        <div
          role="status"
          className="mb-4 rounded-2xl border border-terracotta/50 bg-terracotta/10 p-3 flex items-start justify-between gap-3"
        >
          <p className="text-sm leading-snug">{terminalOutcome}</p>
          <button
            type="button"
            onClick={() => setTerminalOutcome(null)}
            className="shrink-0 min-h-9 px-3 rounded-full border border-op-border text-xs"
          >
            {tr("close")}
          </button>
        </div>
      )}

      {terminalPending.length > 0 && (
        <section className="mb-6">
          <div className="font-mono text-[10px] tracking-[0.16em] uppercase text-terracotta mb-2">
            <span aria-hidden>{"📱 "}</span>
            {tr("terminalHeading")}
          </div>
          <ul className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
            {terminalPending.map((p) => (
              <TerminalPendingCard
                key={p.id}
                pending={p}
                serviceMode={serviceMode}
                tenantSlug={tenantSlug}
                devices={devices}
                chosenDevice={terminalChoice.selected}
                onChooseDevice={terminalChoice.choose}
                chargeLocked={chargeLocked}
                canResolve={canResolveTerminal}
                busy={chargingPaymentId === p.id}
                onCharged={() => startTx(() => router.refresh())}
                onExternalApproved={setInvoiceAfterSettle}
                onBusyChange={setChargingPaymentId}
                onOutcome={setTerminalOutcome}
              />
            ))}
          </ul>
        </section>
      )}

      {breBPending.length > 0 && (
        <section className="mb-6">
          <div className="font-mono text-[10px] tracking-[0.16em] uppercase text-terracotta mb-2">
            <span aria-hidden>{"📲 "}</span>
            {tr("breBHeading")}
          </div>
          <ul className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
            {breBPending.map((p) => (
              <li key={p.id} className="space-y-1">
                <div className="font-mono text-[10px] tracking-wider uppercase text-op-muted truncate">
                  {hiddenPlaceLabel(p.order) ??
                    (serviceMode === "counter"
                      ? tr("orderLabel", { code: displayOrderCode(p.order.shortCode) })
                      : tr("tableWithCode", {
                          number: p.order.tableNumber,
                          code: displayOrderCode(p.order.shortCode),
                        }))}
                </div>
                <BreBPendingCard
                  pending={p}
                  amountLabel={fmtCOP(p.amountCents)}
                  methodLabel={methodLabel(p.method)}
                  tenantSlug={tenantSlug}
                  chargeLocked={chargeLocked}
                  onApproved={() => startTx(() => router.refresh())}
                  onChanged={() => startTx(() => router.refresh())}
                />
              </li>
            ))}
          </ul>
        </section>
      )}

      {cashPending.length > 0 && (
        <section className="mb-6">
          <div className="font-mono text-[10px] tracking-[0.16em] uppercase text-[#1E5339] mb-2">
            <span aria-hidden>{"💵 "}</span>
            {tr("cashHeading")}
          </div>
          <ul className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
            {cashPending.map((c) => (
              <CashCard
                key={c.id}
                pending={c}
                serviceMode={serviceMode}
                chargeLocked={chargeLocked}
                onSettle={() => setSettlingId(c.id)}
              />
            ))}
          </ul>
        </section>
      )}

      {groups.length > 0 && (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {groups.map((g) => (
            <div
              key={g.key}
              className="border border-op-border rounded-2xl bg-op-surface flex flex-col"
            >
              <div className="px-4 py-3 border-b border-op-border flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-display text-2xl truncate" title={g.label}>
                    {g.label}
                  </div>
                  {g.sublabel && (
                    <div className="font-mono text-[10px] tracking-[0.14em] uppercase text-op-muted truncate">
                      {g.sublabel}
                    </div>
                  )}
                </div>
                <div className="font-mono text-[10px] tracking-[0.14em] uppercase text-op-muted">
                  {tr("roundsCount", { count: g.rounds.length })}
                </div>
              </div>
              <ul className="p-3 space-y-3">
                {g.rounds.map((r) => (
                  <RoundCard
                    key={r.id}
                    round={r}
                    serviceMode={serviceMode}
                    pendingServed={pendingServed}
                    onServeItems={serveItems}
                  />
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}

      {settling && (
        <CashSettleModal
          pending={settling}
          serviceMode={serviceMode}
          onClose={() => setSettlingId(null)}
          onDone={() => {
            setSettlingId(null);
            startTx(() => router.refresh());
          }}
        />
      )}

      {/* Factura tras confirmar el datáfono del comercio — mismas dos
          opciones (genérica / personalizada) que en efectivo/Kushki. */}
      {invoiceAfterSettle && (
        <div
          className="fixed inset-0 z-50 bg-ink/40 flex items-end md:items-center justify-center p-0 md:p-6"
          onClick={() => setInvoiceAfterSettle(null)}
        >
          <div
            className="flex flex-col overflow-hidden w-full md:max-w-md bg-op-surface rounded-t-3xl md:rounded-3xl border border-op-border max-h-[92dvh]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className={scrollDialogStickyHeaderOpSpaceYCenter}>
              <span className="font-medium">{tr("invoiceAfterSettle")}</span>
              <button
                type="button"
                onClick={() => setInvoiceAfterSettle(null)}
                aria-label={tr("close")}
                className="text-op-muted text-sm min-h-[44px] min-w-[44px] -mt-2 -mr-2"
              >
                {"✕"}
              </button>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain pt-4 px-5 pb-5 space-y-3">
            <InvoiceRequestPanel
              tenantSlug={tenantSlug}
              orderId={invoiceAfterSettle.orderId}
              orderPaid={invoiceAfterSettle.paid}
              issuedInvoiceUrl={invoiceAfterSettle.invoiceId ? `/factura/${invoiceAfterSettle.invoiceId}` : null}
              existing={null}
              operatorMode
              staffPrint={staffPrint}
            />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function CancelledCard({
  cancelled,
  serviceMode,
  busy,
  onAck,
}: {
  cancelled: CancelledPending;
  serviceMode: "table" | "counter";
  busy: boolean;
  onAck: () => void;
}) {
  const tr = useTranslations("serve");
  const cancelledPlace = orderPlace({
    tableNumber: cancelled.order.tableNumber,
    tableKind: cancelled.order.tableKind,
    orderType: cancelled.order.orderType,
    customerName: cancelled.order.customerName,
    pickupName: cancelled.order.pickupName,
    shortCode: cancelled.order.shortCode,
  });
  const title =
    cancelledPlace.kind === "pickup"
      ? tr("pickupLabel", { name: cancelledPlace.call.name })
      : cancelledPlace.kind !== "table"
        ? tr("counterWithName", {
            name: cancelledPlace.call.name,
            code: displayOrderCode(cancelled.order.shortCode),
          })
        : serviceMode === "counter"
          ? tr("orderLabel", { code: displayOrderCode(cancelled.order.shortCode) })
          : tr("tableWithCode", {
              number: cancelledPlace.number,
              code: displayOrderCode(cancelled.order.shortCode),
            });
  return (
    <li className="rounded-2xl border-2 border-danger/40 bg-danger/5 p-4 flex flex-col">
      <div className="flex items-center justify-between gap-2">
        <div className="font-mono text-[10px] tracking-wider uppercase text-danger truncate">
          {title}
        </div>
        {cancelled.cancelledAt && (
          <span className="font-mono text-[10px] text-op-muted shrink-0">
            {timeAgo(cancelled.cancelledAt, tr)}
          </span>
        )}
      </div>
      <div className="mt-2 text-sm">
        <ul className="space-y-0.5">
          {cancelled.items.map((i) => (
            <li key={i.id} className="line-through text-op-muted">
              {i.qty}
              {"× "}
              {i.name}
            </li>
          ))}
        </ul>
      </div>
      {cancelled.reason && (
        <div className="mt-2 text-xs text-ink-3">
          {tr("cancelledMotive")} <span className="italic">{cancelled.reason}</span>
        </div>
      )}
      <div className="text-[11px] text-op-muted mt-2">
        {tr("cancelledTellCustomer")}
      </div>
      <button
        type="button"
        onClick={onAck}
        disabled={busy}
        className="mt-3 h-9 px-4 rounded-full bg-danger text-bone text-sm font-medium disabled:opacity-50"
      >
        {busy ? tr("cancelledConfirming") : tr("cancelledAcked")}
      </button>
    </li>
  );
}

function timeAgo(
  iso: string,
  tr: (key: string, values?: Record<string, string | number>) => string,
): string {
  const ms = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return tr("timeNow");
  if (mins < 60) return tr("timeMinutes", { mins });
  const h = Math.floor(mins / 60);
  return tr("timeHoursMinutes", { hours: h, mins: mins % 60 });
}

function WaiterCallCard({
  call,
  serviceMode,
  busy,
  onAck,
}: {
  call: WaiterCall;
  serviceMode: "table" | "counter";
  busy: boolean;
  onAck: () => void;
}) {
  const tr = useTranslations("serve");
  return (
    <li className="rounded-2xl border-2 border-terracotta/50 bg-terracotta/10 p-4 flex flex-col gap-3">
      <div className="flex items-center justify-between">
        <div>
          <div className="font-display text-2xl">
            {/* Una llamada al mesero sólo nace de un QR de mesa o de la
                mesa misma, así que el número siempre es ≥ 0; el guardia
                está para que, si algún día no lo fuera, el aviso diga el
                código y no «Mesa -1000». */}
            {serviceMode === "counter" || call.tableNumber < 0
              ? tr("callOrder", { code: call.scope === "table" ? call.shortCode : displayOrderCode(call.shortCode) })
              : tr("callTable", { number: call.tableNumber })}
          </div>
          <div className="font-mono text-[10px] tracking-wider uppercase text-op-muted">
            {call.scope === "table" ? call.shortCode : displayOrderCode(call.shortCode)}
          </div>
        </div>
        <CashAge createdAt={call.calledAt} />
      </div>
      <div className="flex items-center gap-2 text-sm text-ink">
        <span className="w-7 h-7 rounded-full bg-terracotta/25 text-terracotta inline-flex items-center justify-center shrink-0">
          <BellIcon />
        </span>
        <span>{tr("callRequest")}</span>
      </div>
      <button
        onClick={onAck}
        disabled={busy}
        className="h-11 rounded-xl bg-terracotta text-bone text-sm font-medium active:scale-[0.98] transition-transform disabled:opacity-60"
      >
        {busy ? tr("callBusy") : tr("callOnMyWay")}
      </button>
    </li>
  );
}

function BellIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
    </svg>
  );
}

function TerminalPendingCard({
  pending,
  serviceMode,
  tenantSlug,
  devices,
  chosenDevice,
  onChooseDevice,
  chargeLocked,
  canResolve,
  busy,
  onCharged,
  onExternalApproved,
  onBusyChange,
  onOutcome,
}: {
  pending: TerminalPending;
  serviceMode: "table" | "counter";
  tenantSlug: string;
  devices: { id: string; label: string }[];
  // El datáfono elegido (el único, o el último elegido en este aparato).
  chosenDevice: { id: string; label: string } | null;
  onChooseDevice: (deviceId: string) => void;
  chargeLocked: boolean;
  canResolve: boolean;
  busy: boolean;
  onCharged: () => void;
  // Se llama tras aprobar el datáfono del comercio (para ofrecer factura).
  onExternalApproved: (invoice: InvoiceAfterSettle) => void;
  onBusyChange: (id: string | null) => void;
  // Mensaje que sobrevive a la tarjeta (ver `terminalOutcome` del tablero).
  onOutcome: (message: string) => void;
}) {
  const tr = useTranslations("serve");
  const tAttempt = useTranslations("terminalAttempt");
  const apiError = useApiError();
  const [err, setErr] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  // pending.amountCents YA es el TOTAL (food + tip).
  const total = pending.amountCents;
  const isExternal = pending.method === "external_terminal";
  // Kushki ya enviado al equipo: hay un cobro en curso, no se reenvía ni se
  // cancela. Sin enviar: "Cobrar" (si hay equipo) o "Cancelar solicitud".
  const sentToDevice = !isExternal && !pending.replaceable;
  const attemptState = useTerminalAttemptState(sentToDevice ? pending.terminalAttempt : null);
  const hiddenPlaceLabel = useHiddenPlaceLabel();
  const title =
    hiddenPlaceLabel(pending.order) ??
    (serviceMode === "counter"
      ? tr("orderLabel", { code: displayOrderCode(pending.order.shortCode) })
      : tr("tableWithCode", {
          number: pending.order.tableNumber,
          code: displayOrderCode(pending.order.shortCode),
        }));

  async function charge() {
    const device = chosenDevice;
    if (!device) {
      setErr(devices.length === 0 ? tr("terminalNoDevice") : tr("terminalPickFirst"));
      return;
    }
    onBusyChange(pending.id);
    setErr(null);
    const res = await fetch(`/api/tenant/${tenantSlug}/terminal/charge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ paymentId: pending.id, deviceId: device.id }),
    });
    onBusyChange(null);
    if (res.ok) {
      // Aprobado por otro monto (propina del datáfono, parcial) o «monto
      // cobrado distinto»: el aviso queda en el tablero aunque la tarjeta se vaya.
      const okJson = (await res.clone().json().catch(() => ({}))) as Record<string, unknown>;
      const amountOutcome = terminalChargeOutcomeText(okJson, title, tAttempt, fmtCOP);
      if (amountOutcome) onOutcome(amountOutcome);
    }
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      // j.message trae el detalle real del datáfono (rechazo/error); j.error
      // es el código interno. Los códigos conocidos (p. ej. Kushki rechazó la
      // solicitud por validación) van traducidos; si no, el mensaje humano.
      const message = apiError(j, j.message ?? j.error ?? tr("terminalSendError"));
      setErr(message);
      // Cancelado en el equipo o rechazado: el pago se declina y esta
      // tarjeta desaparece con el refresco; el aviso queda en el tablero.
      if (j.status === "canceled" || j.status === "declined") {
        onOutcome(tr("terminalOutcome", { place: title, message }));
      }
      return;
    }
    onCharged();
  }

  /**
   * "Cancelar solicitud" del datáfono Kushki que nadie envió al equipo: la
   * cuenta queda libre para cobrarse de otra forma. Si mientras tanto se
   * envió, el servidor rebota con pending_payment_in_flight.
   */
  async function cancelRequest() {
    if (!window.confirm(tr("terminalCancelConfirm"))) return;
    onBusyChange(pending.id);
    setCancelling(true);
    setErr(null);
    try {
      const res = await fetch(`/api/operator/payments/${pending.id}/cancel-request`, { method: "POST" });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        setErr(apiError(j, tr("terminalCancelError")));
      }
    } catch {
      setErr(tr("terminalCancelError"));
    } finally {
      setCancelling(false);
      onBusyChange(null);
    }
    onCharged();
  }

  /**
   * Settle de external_terminal: el mesero ya cobró con su POS
   * propio y reporta el resultado. No hay push a ningún hardware,
   * es sólo marcar approved o declined en MESAPAY.
   */
  async function settleExternal(action: "approve" | "decline") {
    onBusyChange(pending.id);
    setErr(null);
    const res = await fetch(
      `/api/operator/payments/${pending.id}/settle-external-terminal`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action }),
      },
    );
    onBusyChange(null);
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      setErr(j.error ?? tr("terminalSettleError"));
      return;
    }
    // Aprobado con el datáfono propio → ofrecer factura (como en efectivo/
    // Kushki, que caen en la pantalla de "listo"). Rechazado no factura.
    if (action === "approve") {
      const result = await res.json().catch(() => ({}));
      onExternalApproved({
        orderId: pending.order.id,
        paid: result.paid === true,
        invoiceId: typeof result.invoiceId === "string" ? result.invoiceId : null,
      });
    }
    onCharged();
  }

  return (
    <li className="rounded-2xl border-2 border-terracotta bg-terracotta/10 p-4 flex flex-col">
      <div className="flex items-center justify-between gap-2">
        <div className="font-mono text-[10px] tracking-wider uppercase text-terracotta truncate">
          {title}
        </div>
        <span className="font-mono text-[10px] text-op-muted shrink-0">
          {timeAgoStr(pending.createdAt, tr)}
        </span>
      </div>
      {isExternal && (
        <div className="font-mono text-[9px] tracking-wider uppercase text-op-muted mt-1">
          {tr("terminalOwnDevice")}
        </div>
      )}
      {(attemptState === "answered" || attemptState === "no_answer") && (
        <div className="font-mono text-[10px] tracking-wider uppercase text-terracotta mt-1">
          {attemptState === "answered" ? tr("terminalSentAnswered") : tr("terminalSentNoAnswer")}
        </div>
      )}
      <div className="mt-2 flex items-baseline justify-between">
        <span className="font-mono text-[10px] tracking-wider uppercase text-op-muted">
          {tr("charge")}
        </span>
        <span className="font-display text-3xl tabular text-terracotta">
          {fmtCOP(total)}
        </span>
      </div>
      {pending.tipCents > 0 && (
        <div className="text-[11px] text-op-muted mt-0.5 text-right">
          {tr("includesTip", { amount: fmtCOP(pending.tipCents) })}
        </div>
      )}
      <div className="text-[11px] text-op-muted mt-2">
        {isExternal
          ? tr("terminalSwipeExternal")
          : sentToDevice
            ? // Con datos del intento, el detalle lo pone TerminalAttemptActions.
              pending.terminalAttempt
              ? null
              : tr("terminalSentWaiting")
            : devices.length > 0
              ? tr("terminalBringDevice")
              : tr("terminalNoDeviceHint")}
      </div>
      {!isExternal && !sentToDevice && (
        <div className="text-[11px] text-op-muted mt-0.5">{tr("terminalNotSent")}</div>
      )}
      {sentToDevice && (
        // Enviado y sin aprobar. En curso: «Cancelar en el datáfono». El
        // equipo contestó que no: «Reintentar en el datáfono» / «Cancelar y
        // cobrar de otra forma», al instante (mesero incluido, salvo "solo
        // el administrador cobra"). En curso o sin respuesta: resolución
        // manual inmediata para el administrador (el
        // mesero nunca lo ve).
        <div className="mt-2">
          <TerminalAttemptActions
            paymentId={pending.id}
            amountCents={total}
            attempt={pending.terminalAttempt}
            pushedAt={pending.pushedAt}
            tenantSlug={tenantSlug}
            fallbackDeviceId={chosenDevice?.id ?? null}
            canResolve={canResolve}
            chargeLocked={chargeLocked}
            disabled={busy}
            onChanged={onCharged}
            onOutcome={(message) => onOutcome(tr("terminalOutcome", { place: title, message }))}
          />
        </div>
      )}
      {err && <div className="mt-1 text-[11px] text-danger">{err}</div>}
      {chargeLocked && !sentToDevice ? (
        // Cobro reservado al administrador: el mesero ve el pendiente
        // (tiene que acompañar la mesa) pero no las acciones de plata. (Ya
        // enviado, el aviso lo pone TerminalAttemptActions.)
        <div className="mt-3 rounded-xl border border-op-border bg-op-bg px-3 py-2 text-[11px] text-op-muted text-center">
          {tr("chargeAdminOnly")}
        </div>
      ) : isExternal ? (
        <div className="mt-3 grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => settleExternal("decline")}
            disabled={busy}
            className="h-10 rounded-full border border-op-border bg-paper text-ink text-sm disabled:opacity-60"
          >
            {tr("terminalDeclined")}
          </button>
          <button
            type="button"
            onClick={() => settleExternal("approve")}
            disabled={busy}
            className="h-10 rounded-full bg-terracotta text-bone font-medium text-sm disabled:opacity-60"
          >
            {busy ? "…" : tr("terminalApproved")}
          </button>
        </div>
      ) : sentToDevice ? null : (
        <div className="mt-3 flex flex-col gap-2">
          <TerminalPicker
            devices={devices}
            selectedId={chosenDevice?.id ?? null}
            onChoose={onChooseDevice}
            disabled={busy}
          />
          {devices.length > 0 && (
            <button
              type="button"
              onClick={charge}
              disabled={busy || !chosenDevice}
              className="h-10 rounded-full bg-terracotta text-bone font-medium text-sm disabled:opacity-60"
            >
              {busy && !cancelling
                ? tr("terminalSending")
                : tr("terminalChargeAmount", { amount: fmtCOP(total) })}
            </button>
          )}
          <button
            type="button"
            onClick={cancelRequest}
            disabled={busy}
            className="h-10 rounded-full border border-op-border bg-paper text-ink text-sm disabled:opacity-60"
          >
            {cancelling ? tr("terminalCancelling") : tr("terminalCancelRequest")}
          </button>
        </div>
      )}
    </li>
  );
}

function timeAgoStr(
  iso: string,
  tr: (key: string, values?: Record<string, string | number>) => string,
): string {
  const ms = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return tr("timeNow");
  if (mins < 60) return tr("timeMinutes", { mins });
  return tr("timeHoursMinutes", { hours: Math.floor(mins / 60), mins: mins % 60 });
}

function CashCard({
  pending,
  serviceMode,
  chargeLocked,
  onSettle,
}: {
  pending: CashPending;
  serviceMode: "table" | "counter";
  chargeLocked: boolean;
  onSettle: () => void;
}) {
  const tr = useTranslations("serve");
  const hiddenPlaceLabel = useHiddenPlaceLabel();
  return (
    <li className="rounded-2xl border-2 border-terracotta/50 bg-terracotta/5 p-4 flex flex-col gap-3">
      <div className="flex items-center justify-between">
        <div>
          <div className="font-display text-2xl">
            {hiddenPlaceLabel(pending.order) ??
              (serviceMode === "counter"
                ? tr("orderLabel", { code: displayOrderCode(pending.order.shortCode) })
                : tr("tableLabel", { number: pending.order.tableNumber }))}
          </div>
          <div className="font-mono text-[10px] tracking-wider uppercase text-op-muted">
            {displayOrderCode(pending.order.shortCode)}
          </div>
        </div>
        <CashAge createdAt={pending.createdAt} />
      </div>
      <div>
        <div className="font-mono text-[10px] tracking-wider uppercase text-op-muted">
          {tr("charge")}
        </div>
        <div className="font-display text-3xl tabular">
          {fmtCOP(pending.amountCents)}
        </div>
      </div>
      {pending.cashTenderCents != null &&
        pending.cashTenderCents >= pending.amountCents && (
          <div className="rounded-lg border border-[#7F5A1F]/40 bg-[#C98A2E]/15 p-2.5 text-[12px]">
            <div className="font-medium text-[#7F5A1F]">
              {tr("cashWillPayWith", {
                amount: fmtCOP(pending.cashTenderCents),
              })}
            </div>
            {pending.cashTenderCents > pending.amountCents && (
              <div className="text-ink-3 mt-0.5">
                {tr("cashBring")}{" "}
                <span className="font-mono tabular font-semibold">
                  {fmtCOP(pending.cashTenderCents - pending.amountCents)}
                </span>{" "}
                {tr("cashChange")}
              </div>
            )}
          </div>
        )}
      {chargeLocked ? (
        <div className="rounded-xl border border-op-border bg-op-bg px-3 py-2 text-[11px] text-op-muted text-center">
          {tr("chargeAdminOnly")}
        </div>
      ) : (
        <button
          onClick={onSettle}
          className="h-11 rounded-xl bg-terracotta text-bone text-sm font-medium active:scale-[0.98] transition-transform"
        >
          {tr("cashRegister")}
        </button>
      )}
    </li>
  );
}

function CashAge({ createdAt }: { createdAt: string }) {
  const tr = useTranslations("serve");
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15000);
    return () => clearInterval(t);
  }, []);
  const mins = Math.floor((now - new Date(createdAt).getTime()) / 60000);
  const tint =
    mins >= 5 ? "text-danger" : mins >= 2 ? "text-[#C98A2E]" : "text-op-muted";
  return (
    <span className={"font-mono text-xs tabular " + tint}>
      {mins < 1 ? tr("timeNow") : tr("timeMinutes", { mins })}
    </span>
  );
}

function RoundCard({
  round: r,
  serviceMode,
  pendingServed,
  onServeItems,
}: {
  round: Round;
  serviceMode: "table" | "counter";
  pendingServed: Set<string>;
  onServeItems: (items: Item[]) => void;
}) {
  const mode = r.order.servingMode;

  // "Fuertes juntos": mains wait for every main to be ready; everything
  // else still goes out as soon as it's done. Rounds with no mains fall
  // back to plain as-ready.
  const mainItems = r.items.filter((i) => i.categoryKind === "main");
  const fuertesJuntos = mode === "together" && mainItems.length > 0;
  const mainsAllReady =
    !fuertesJuntos || mainItems.every((i) => i.kitchenStatus === "ready");
  const mainsCooking = mainItems.filter(
    (i) => i.kitchenStatus !== "ready",
  ).length;

  // Ready-unserved items that we render as individual "entregar" cards:
  //  - always: non-mains in fuertesJuntos mode
  //  - always: everything in asReady mode (mains included)
  const loose = r.items.filter((i) => {
    if (i.kitchenStatus !== "ready") return false;
    if (i.servedAt || pendingServed.has(i.id)) return false;
    if (fuertesJuntos && i.categoryKind === "main") return false;
    return true;
  });

  // Mains ready but still waiting on other mains → show a waiting card
  const mainsUnserved = mainItems.filter(
    (i) => !i.servedAt && !pendingServed.has(i.id),
  );
  const mainsReadyUnserved = mainsUnserved.filter(
    (i) => i.kitchenStatus === "ready",
  );

  return (
    <>
      {loose.length > 0 && (
        <LooseItemsCard
          round={r}
          serviceMode={serviceMode}
          items={loose}
          onServe={onServeItems}
        />
      )}

      {fuertesJuntos && !mainsAllReady && mainsReadyUnserved.length > 0 && (
        <MainsWaitingCard round={r} cookingCount={mainsCooking} />
      )}

      {fuertesJuntos && mainsAllReady && mainsUnserved.length > 0 && (
        <MainsBulkCard
          round={r}
          serviceMode={serviceMode}
          items={mainsUnserved}
          onServe={() => onServeItems(mainsUnserved)}
        />
      )}
    </>
  );
}

function LooseItemsCard({
  // Multi-item card with a checkbox per dish (default checked) and a
  // single "Entregar N" button at the bottom. Matches how a waiter
  // physically picks up dishes — they grab everything for a table at
  // once, and only uncheck a plate if they're holding it back (still
  // arranging, customer asked to delay, etc.). For a single-item
  // round the checkbox still shows but the friction is minimal.
  round: r,
  serviceMode,
  items,
  onServe,
}: {
  round: Round;
  serviceMode: "table" | "counter";
  items: Item[];
  onServe: (items: Item[]) => void;
}) {
  const tr = useTranslations("serve");
  const isPickup = r.order.orderType === "pickup";
  // A quién se le entrega. En recogida y en una venta de caja hay un
  // nombre que llamar; en una mesa del salón, no (se entrega en la mesa).
  const place = orderPlace({
    tableNumber: r.order.tableNumber,
    tableKind: r.order.tableKind,
    orderType: r.order.orderType,
    customerName: r.order.customerName,
    pickupName: r.order.pickupName,
    shortCode: r.order.shortCode,
  });
  // A quién se le entrega: la recogida ya se nombraba así, y ahora también
  // la venta de caja. Una mesa del salón no llama a nadie: se entrega ahí.
  const deliverName = place.kind === "table" ? null : place.call.name;

  // Otros ítems del MISMO pedido/ronda que todavía no están listos (siguen en
  // cocina/barra). Los mostramos como nota al pie para que el mesero sepa que
  // falta algo de ese pedido y no se lleve sólo lo listo dando la mesa por
  // completa.
  const cooking = r.items.filter(
    (i) => i.kitchenStatus !== "ready" && !i.servedAt,
  );

  // Selection state. Default: all items checked.
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(items.map((i) => i.id)),
  );
  const currentIds = useMemo(() => items.map((i) => i.id), [items]);
  // Snapshot of what the props looked like last render — used to tell
  // "items just got delivered" (shrink) apart from "a new item arrived"
  // (grow). Different reactions to each.
  const prevIdsRef = useRef<string[]>(currentIds);
  useEffect(() => {
    const prevIds = prevIdsRef.current;
    const prevSet = new Set(prevIds);
    const someRemoved = prevIds.some((id) => !currentIds.includes(id));
    if (someRemoved) {
      // A delivery just landed (the items we sent disappeared from the
      // round). Reset to "all remaining items checked" so the dishes
      // the waiter held back are queued up for the next trip without
      // them having to re-tick.
      setSelected(new Set(currentIds));
    } else {
      // Pure addition (new item became ready while the card is open).
      // Keep whatever the user already toggled and default newcomers
      // to checked so the bulk button stays usable.
      setSelected((prev) => {
        const next = new Set<string>();
        for (const id of currentIds) {
          if (prevSet.has(id)) {
            if (prev.has(id)) next.add(id);
          } else {
            next.add(id);
          }
        }
        return next;
      });
    }
    prevIdsRef.current = currentIds;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentIds.join(",")]);

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function selectAll(value: boolean) {
    setSelected(value ? new Set(currentIds) : new Set());
  }

  const selectedItems = items.filter((i) => selected.has(i.id));
  const allChecked = selectedItems.length === items.length;
  const noneChecked = selectedItems.length === 0;

  return (
    <li className="rounded-xl border-2 border-[#2E6B4C]/50 bg-[#2E6B4C]/5 p-3">
      <div className="flex items-center justify-between">
        <div className="font-mono text-[10px] tracking-wider uppercase text-op-muted truncate">
          {isPickup
            ? tr("pickupLabel", {
                name: r.order.pickupName ?? displayOrderCode(r.order.shortCode),
              })
            : tr("roundFuertes", { code: displayOrderCode(r.order.shortCode), seq: r.seq })}
        </div>
        {r.readyAt && <PassTimer readyAt={r.readyAt} />}
      </div>
      <PlacedByLine
        name={r.placedByName}
        role={r.placedByRole}
        className="mt-0.5 font-mono text-[10px] tracking-wider uppercase text-op-muted truncate"
      />

      <ul className="mt-2 space-y-2">
        {items.map((i) => {
          const checked = selected.has(i.id);
          return (
            <li key={i.id} className="flex items-start gap-3">
              <button
                type="button"
                onClick={() => toggle(i.id)}
                aria-pressed={checked}
                aria-label={
                  checked
                    ? tr("removeItem", { name: i.name })
                    : tr("addItem", { name: i.name })
                }
                className={
                  "mt-0.5 w-5 h-5 shrink-0 rounded border-2 flex items-center justify-center transition-colors " +
                  (checked
                    ? "bg-ok border-ok text-bone"
                    : "bg-paper border-op-border text-transparent")
                }
              >
                {"✓"}
              </button>
              <div className="flex-1 min-w-0">
                <div className="text-sm">
                  <span className="font-mono">{i.qty}</span>
                  {"× "}
                  {i.name}
                </div>
                {i.modifiers.length > 0 && (
                  <div className="text-xs text-op-muted mt-0.5 space-y-0.5">
                    {i.modifiers.map((g, idx) => (
                      <div key={idx}>
                        {"- "}
                        {g}
                      </div>
                    ))}
                  </div>
                )}
                {i.notes && (
                  <div className="text-xs italic text-terracotta mt-0.5">
                    {"“"}
                    {i.notes}
                    {"”"}
                  </div>
                )}
                <StationPill station={i.station} />
              </div>
              {i.guestName && !isPickup && (
                <span className="shrink-0 font-mono text-[10px] tracking-wider uppercase text-terracotta bg-terracotta/10 px-1.5 py-0.5 rounded">
                  {i.guestName}
                </span>
              )}
            </li>
          );
        })}
      </ul>

      {items.length > 1 && (
        <button
          type="button"
          onClick={() => selectAll(!allChecked)}
          className="mt-2 text-[11px] font-mono tracking-wider uppercase text-op-muted hover:text-ink"
        >
          {allChecked ? tr("deselectAll") : tr("selectAll")}
        </button>
      )}

      <button
        onClick={() => onServe(selectedItems)}
        disabled={noneChecked}
        className="mt-3 w-full h-11 rounded-xl bg-ok text-bone text-sm font-medium active:scale-[0.98] transition-transform disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {noneChecked
          ? tr("selectDishes")
          : deliverName
            ? selectedItems.length > 1
              ? tr("deliveredToCount", { name: deliverName, count: selectedItems.length })
              : tr("deliveredTo", { name: deliverName })
            : serviceMode === "counter"
              ? selectedItems.length > 1
                ? tr("deliveredCount", { count: selectedItems.length })
                : tr("delivered")
              : tr("deliverCount", { count: selectedItems.length })}
      </button>

      {cooking.length > 0 && (
        <div className="mt-3 pt-2 border-t border-dashed border-op-border/60">
          <div className="font-mono text-[10px] tracking-wider uppercase text-op-muted mb-1">
            {tr("stillCooking", { count: cooking.length })}
          </div>
          <ul className="space-y-0.5">
            {cooking.map((i) => (
              <li
                key={i.id}
                className="text-xs text-op-muted flex items-start gap-1.5"
              >
                <span aria-hidden className="mt-px">
                  {"⏳"}
                </span>
                <span>
                  <span className="font-mono">{i.qty}</span>
                  {"× "}
                  {i.name}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </li>
  );
}

function MainsWaitingCard({
  round: r,
  cookingCount,
}: {
  round: Round;
  cookingCount: number;
}) {
  const tr = useTranslations("serve");
  return (
    <li className="rounded-xl border border-dashed border-op-border bg-op-bg p-3">
      <div className="flex items-center justify-between">
        <div className="font-mono text-[10px] tracking-wider uppercase text-op-muted">
          {tr("roundFuertes", { code: displayOrderCode(r.order.shortCode), seq: r.seq })}
        </div>
        <span className="font-mono text-[9px] tracking-wider uppercase text-terracotta bg-terracotta/10 px-1.5 py-0.5 rounded">
          {tr("badgeMainsTogether")}
        </span>
      </div>
      <PlacedByLine
        name={r.placedByName}
        role={r.placedByRole}
        className="mt-0.5 font-mono text-[10px] tracking-wider uppercase text-op-muted truncate"
      />
      <div className="mt-2 text-xs text-op-muted">
        {tr("waitingKitchen", { count: cookingCount })}
      </div>
    </li>
  );
}

function MainsBulkCard({
  round: r,
  serviceMode,
  items,
  onServe,
}: {
  round: Round;
  serviceMode: "table" | "counter";
  items: Item[];
  onServe: () => void;
}) {
  const tr = useTranslations("serve");
  // A quién se le entrega cuando la cuenta no vive en una mesa del salón.
  const place = orderPlace(r.order);
  const hiddenPlaceName = place.kind === "table" ? null : place.call.name;
  return (
    <li className="rounded-xl border-2 border-[#2E6B4C]/50 bg-[#2E6B4C]/5 p-3">
      <div className="flex items-center justify-between">
        <div className="font-mono text-[10px] tracking-wider uppercase text-op-muted">
          {tr("roundFuertesJuntos", { code: displayOrderCode(r.order.shortCode), seq: r.seq })}
        </div>
        {r.readyAt && <PassTimer readyAt={r.readyAt} />}
      </div>
      <PlacedByLine
        name={r.placedByName}
        role={r.placedByRole}
        className="mt-0.5 font-mono text-[10px] tracking-wider uppercase text-op-muted truncate"
      />
      <ul className="mt-2 space-y-1 text-sm">
        {items.map((i) => (
          <li key={i.id} className="flex items-start gap-2">
            <div className="flex-1">
              <span className="font-mono">{i.qty}</span>
              {"× "}
              {i.name}
              {i.modifiers.length > 0 && (
                <div className="text-xs text-op-muted mt-0.5 space-y-0.5">
                  {i.modifiers.map((g, idx) => (
                    <div key={idx}>
                      {"- "}
                      {g}
                    </div>
                  ))}
                </div>
              )}
              {i.notes && (
                <div className="text-xs italic text-terracotta mt-0.5">
                  {"“"}
                  {i.notes}
                  {"”"}
                </div>
              )}
              <StationPill station={i.station} />
            </div>
            {i.guestName && (
              <span className="shrink-0 font-mono text-[10px] tracking-wider uppercase text-terracotta bg-terracotta/10 px-1.5 py-0.5 rounded">
                {i.guestName}
              </span>
            )}
          </li>
        ))}
      </ul>
      <button
        onClick={onServe}
        className="mt-3 w-full h-11 rounded-xl bg-ok text-bone text-sm font-medium active:scale-[0.98] transition-transform"
      >
        {hiddenPlaceName
          ? tr("deliveredTo", { name: hiddenPlaceName })
          : serviceMode === "counter"
            ? tr("deliveredToOrder", { code: displayOrderCode(r.order.shortCode) })
            : tr("deliveredToTable", { number: r.order.tableNumber })}
      </button>
    </li>
  );
}

/**
 * Tiny pill that tells the waiter where to grab a non-kitchen item from.
 * For kitchen items we render nothing — that's the default and the
 * waiter knows to head to the pass without a label.
 */
function StationPill({ station }: { station: Station }) {
  const tr = useTranslations("serve");
  if (station === "kitchen") return null;
  if (station === "bar") {
    return (
      <span className="inline-flex items-center gap-1 mt-1 font-mono text-[10px] tracking-wider uppercase text-[#7F5A1F] bg-[#C98A2E]/15 px-1.5 py-0.5 rounded">
        <span aria-hidden>{"🍷 "}</span>
        {tr("stationBar")}
      </span>
    );
  }
  // counter
  return (
    <span className="inline-flex items-center gap-1 mt-1 font-mono text-[10px] tracking-wider uppercase text-[#2E6B4C] bg-[#2E6B4C]/10 px-1.5 py-0.5 rounded">
      <span aria-hidden>{"🧊 "}</span>
      {tr("stationCounter")}
    </span>
  );
}

function PassTimer({ readyAt }: { readyAt: string }) {
  const tr = useTranslations("serve");
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15000);
    return () => clearInterval(t);
  }, []);
  const mins = Math.floor((now - new Date(readyAt).getTime()) / 60000);
  const tint =
    mins >= 5 ? "text-danger" : mins >= 2 ? "text-[#C98A2E]" : "text-ok";
  return (
    <span className={"font-mono text-xs tabular " + tint}>
      {mins < 1 ? tr("timeNow") : tr("timeMinutes", { mins })}
    </span>
  );
}
