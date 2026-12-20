"use client";
import { displayOrderCode } from "@/lib/orderCode";
import { startTransition } from "react";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useVisibleEventSource } from "@/lib/useVisibleEventSource";
import { useBatchedRefresh } from "@/lib/useBatchedRefresh";
import { isRefreshMessage } from "@/lib/liveRefresh";
import { PlacedByLine } from "@/components/PlacedByLine";
import { RappiCancellations } from "./RappiCancellations";
import { NewOrderChime } from "./NewOrderChime";
import { ServeAllControl, type ServeAllOutcome } from "./ServeAllControl";
import { cancellationRequiresAdmin } from "@/lib/orders/cancellationPolicy";
import { orderPlace } from "@/lib/orders/orderPlace";
import {
  buildServeAllRequest,
  canServeAll,
  collectServeAllTargets,
} from "@/lib/kds/serveAll";

type KitchenStatus = "placed" | "in_kitchen" | "ready";
type CategoryKind = "starter" | "main" | "side" | "drink" | "dessert" | "other";

type Item = {
  id: string;
  menuItemId: string | null;
  qty: number;
  name: string;
  modifiers: string[];
  notes: string | null;
  guestName: string | null;
  kitchenStatus: KitchenStatus;
  categoryKind: CategoryKind;
  // The bar uses these to drive a countdown that auto-advances the
  // item to "ready" when the configured prep time elapses. Kitchen
  // items still carry the fields (snapshot at send time) but the
  // kitchen board ignores them — cooks mark ready manually.
  prepMinutesSnapshot: number;
  preparationStartedAt: string | null;
  preparationFirstStartedAt: string | null;
  servedAt: string | null;
  // Apurar: el mesero pulsó "🔥 Apurar" desde Mesas. El kitchen
  // board pinta un badge urgente para que el cocinero priorice.
  expediteRequestedAt: string | null;
};

type Round = {
  id: string;
  seq: number;
  status: KitchenStatus;
  placedAt: string;
  readyAt: string | null;
  // Quién montó la ronda cuando fue el personal (snapshot: nombre + rol).
  // Null = pidió el comensal desde su celular.
  placedByName: string | null;
  placedByRole: string | null;
  order: {
    id: string;
    shortCode: string;
    tableNumber: number;
    tableKind?: string;
    servingMode: "asReady" | "together";
    orderType: "dineIn" | "pickup";
    isRappi?: boolean;
    pickupName: string | null;
    /** Nombre con el que se llama al cliente (POS de mostrador). */
    customerName?: string | null;
    etaMinutes: number | null;
    readyEta: string | null;
  };
  items: Item[];
};

type BoardMode = "kitchen" | "bar";

// `labelKey` is resolved through the `kitchen` namespace at render time
// (column titles are user-facing and must be trilingual).
const COLUMNS_KITCHEN: { key: KitchenStatus; labelKey: string; tint: string }[] =
  [
    { key: "placed", labelKey: "colToPrepare", tint: "border-[#C98A2E]/40" },
    { key: "in_kitchen", labelKey: "colInKitchen", tint: "border-[#B8893B]/50" },
    { key: "ready", labelKey: "colReady", tint: "border-[#2E6B4C]/40" },
  ];

// Same 3 columns at the bar, but the middle one is renamed and runs
// a countdown — when the timer hits 0 we auto-flip to "Listo" so the
// bartender doesn't have to babysit drinks they've already poured.
// Manual "Listo" still works for cocktails that finish early.
const COLUMNS_BAR: { key: KitchenStatus; labelKey: string; tint: string }[] = [
  { key: "placed", labelKey: "colToPrepare", tint: "border-[#C98A2E]/40" },
  { key: "in_kitchen", labelKey: "colInPreparation", tint: "border-[#B8893B]/50" },
  { key: "ready", labelKey: "colReady", tint: "border-[#2E6B4C]/40" },
];

const NEXT_STATUS: Record<KitchenStatus, KitchenStatus | null> = {
  placed: "in_kitchen",
  in_kitchen: "ready",
  ready: null,
};

export function KitchenBoard({
  rappi = false,
  tenantSlug,
  serviceMode,
  rounds,
  mode: boardMode = "kitchen",
  serverNow,
  soundScope,
  barSubStation = null,
  viewerRole = null,
}: {
  rappi?: boolean;
  tenantSlug: string;
  serviceMode: "table" | "counter";
  rounds: Round[];
  mode?: BoardMode;
  // Hora del servidor al renderizar (ms). El bar la usa para corregir el
  // reloj del dispositivo y que la cuenta regresiva no se congele si la
  // tablet tiene la hora desfasada.
  serverNow?: number;
  // Vista actual del tablero (sub-estación del bar). Al cambiarla aparecen
  // rondas que ya existían: el pitido de pedido nuevo no debe sonar por eso.
  soundScope?: string;
  // Sub-estación activa del bar (null = todo el bar). «Servir todo» la manda
  // al servidor para que valide contra la misma vista que muestra la página.
  barSubStation?: string | null;
  viewerRole?: string | null;
}) {
  const tr = useTranslations("kitchen");
  const trRappi = useTranslations("rappi");
  const COLUMNS = boardMode === "bar" ? COLUMNS_BAR : COLUMNS_KITCHEN;
  const router = useRouter();
  const [, startTx] = useTransition();
  const [pendingServed, setPendingServed] = useState<Set<string>>(new Set());
  // Optimistic per-item kitchen moves so taps feel instant.
  const [pendingKitchen, setPendingKitchen] = useState<
    Map<string, KitchenStatus>
  >(new Map());
  // (roundId, colKey) -> whether the cancellation form is open for that
  // specific card. Cards can show in multiple columns (one per status) when
  // items have advanced unevenly, so the key includes the column to scope
  // the open state.
  const [cancellingKey, setCancellingKey] = useState<string | null>(null);

  const refreshBoard = useBatchedRefresh(
    () => startTx(() => {
      setPendingServed(new Set());
      setPendingKitchen(new Map());
      router.refresh();
    }),
    tenantSlug,
  );
  useVisibleEventSource(
    `/api/tenant/${tenantSlug}/events`,
    (es) => es.addEventListener("message", (event) => {
      if (rappi && event.data.includes("order.round_cancelled")) window.dispatchEvent(new Event("rappi.cancelled"));
      if (isRefreshMessage(event.data)) refreshBoard();
    }),
    () => { refreshBoard(); if (rappi) window.dispatchEvent(new Event("rappi.cancelled")); },
  );

  async function advanceItems(itemIds: string[], to: KitchenStatus) {
    if (itemIds.length === 0) return;
    setPendingKitchen((prev) => {
      const next = new Map(prev);
      for (const id of itemIds) next.set(id, to);
      return next;
    });
    // Safety net: if SSE never arrives we still clear the optimistic
    // state so the buttons don't stay disabled forever.
    setTimeout(() => {
      setPendingKitchen((prev) => {
        let changed = false;
        const next = new Map(prev);
        for (const id of itemIds) {
          if (next.get(id) === to) {
            next.delete(id);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, 2000);
    await Promise.all(
      itemIds.map((id) =>
        fetch(`/api/operator/order-items/${id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kitchenStatus: to }),
        }),
      ),
    );
    startTx(() => router.refresh());
  }

  async function toggleServed(itemId: string, served: boolean) {
    setPendingServed((prev) => {
      const next = new Set(prev);
      if (served) next.add(itemId);
      else next.delete(itemId);
      return next;
    });
    await fetch(`/api/operator/order-items/${itemId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ served }),
    });
    startTx(() => router.refresh());
  }

  async function serveItems(items: Item[]) {
    const pending = items.filter(
      (i) => !i.servedAt && !pendingServed.has(i.id),
    );
    if (!pending.length) return;
    setPendingServed((prev) => {
      const next = new Set(prev);
      for (const i of pending) next.add(i.id);
      return next;
    });
    await Promise.all(
      pending.map((i) =>
        fetch(`/api/operator/order-items/${i.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ served: true }),
        }),
      ),
    );
    startTx(() => router.refresh());
  }

  // «Servir todo» (roles autorizados por estación): servido optimista de toda la lista
  // congelada al abrir la confirmación; si el servidor falla, se revierte.
  // No toca los ids que recibe el pitido (salen de `rounds`, no de este
  // estado), así que servir o revertir nunca suena como pedido nuevo.
  async function serveAll(itemIds: string[]): Promise<ServeAllOutcome> {
    if (itemIds.length === 0) return { ok: true, served: 0 };
    setPendingServed((prev) => {
      const next = new Set(prev);
      for (const id of itemIds) next.add(id);
      return next;
    });
    const revert = () =>
      setPendingServed((prev) => {
        const next = new Set(prev);
        for (const id of itemIds) next.delete(id);
        return next;
      });
    try {
      const res = await fetch("/api/operator/order-items/serve-all", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          buildServeAllRequest(boardMode, barSubStation, itemIds),
        ),
      });
      const j = (await res.json().catch(() => ({}))) as {
        error?: string;
        served?: number;
      };
      if (!res.ok) {
        revert();
        return { ok: false, error: j.error ?? null };
      }
      startTx(() => router.refresh());
      return { ok: true, served: j.served ?? 0 };
    } catch {
      revert();
      return { ok: false, error: null };
    }
  }

  function effectiveItemStatus(i: Item): KitchenStatus {
    return pendingKitchen.get(i.id) ?? i.kitchenStatus;
  }

  // Reloj ÚNICO del tablero (un solo interval, no uno por tarjeta), corregido
  // contra el reloj del servidor (serverNow). De acá toman la hora la cuenta
  // regresiva del bar, la antigüedad ("hace N min"), el pase y la ETA. Sin la
  // corrección, un dispositivo con la hora atrasada comparaba un timestamp del
  // server contra su reloj local crudo y mostraba mal: una ronda vieja como
  // "<1m" o la cuenta regresiva congelada. Corre en AMBOS tableros.
  // Inicial = hora del servidor al renderizar (mismo valor en SSR y cliente,
  // sin desfase de hidratación). Luego el interval la actualiza cada segundo.
  const [nowMs, setNowMs] = useState(() => serverNow ?? 0);
  useEffect(() => {
    const offset = serverNow != null ? serverNow - Date.now() : 0;
    const t = setInterval(() => setNowMs(Date.now() + offset), 1000);
    return () => clearInterval(t);
  }, [serverNow]);

  // Track which items we've already fired an auto-advance for, so SSE
  // round-trips don't trigger a second PATCH while we're waiting for
  // the server to confirm.
  const autoAdvancedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (boardMode !== "bar" || nowMs === 0) return;
    for (const r of rounds) {
      for (const i of r.items) {
        if (effectiveItemStatus(i) !== "in_kitchen") continue;
        if (!i.preparationStartedAt) continue;
        // Ya se está sirviendo («Servir todo»): no hace falta marcarlo listo.
        if (pendingServed.has(i.id)) continue;
        if (autoAdvancedRef.current.has(i.id)) continue;
        const startedMs = new Date(i.preparationStartedAt).getTime();
        if (nowMs - startedMs >= i.prepMinutesSnapshot * 60_000) {
          autoAdvancedRef.current.add(i.id);
          startTransition(() => { void advanceItems([i.id], "ready"); });
        }
      }
    }
    // Keyed on `nowMs` so this re-checks every second; effectiveItemStatus
    // and advanceItems are read fresh from closures each run.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nowMs, rounds, boardMode]);

  // Cancelación POR PRODUCTO (no por pedido): cancela un item puntual.
  // Si era el último vivo de la ronda, el server cancela la ronda solo.
  async function cancelItem(
    itemId: string,
    reason: string,
    markUnavailable: boolean,
  ) {
    const res = await fetch(`/api/operator/order-items/${itemId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        cancel: { reason, kind: "cancel", markUnavailable },
      }),
    });
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      throw new Error(j.error === "cancellation_admin_required"
        ? tr("preparedCancellationAdminOnly")
        : tr("cancelError"));
    }
    setCancellingKey(null);
    startTx(() => router.refresh());
  }

  const board = (
    <div className="flex-1 grid grid-cols-1 md:grid-cols-3 gap-4 p-6">
      {COLUMNS.map((col) => {
        // Each round appears in every column where it has at least one item
        // in that column's state — so advancing a single item moves just
        // that item across columns instead of holding back the whole round.
        // Apurar: el ítem apurado (no servido) flota ARRIBA en su ronda, y
        // la ronda con algún apurado flota arriba en su columna — vale para
        // cualquier estado, incluido "Por preparar". El sort es estable, así
        // que el resto conserva el orden por placedAt.
        const rushKey = (i: Item) => (i.expediteRequestedAt && !i.servedAt ? 0 : 1);
        const rows = rounds
          .map((r) => ({
            round: r,
            colItems: r.items
              .filter((i) => effectiveItemStatus(i) === col.key)
              .sort((a, b) => rushKey(a) - rushKey(b)),
          }))
          .filter((x) => x.colItems.length > 0)
          .sort(
            (a, b) =>
              Math.min(...a.colItems.map(rushKey)) -
              Math.min(...b.colItems.map(rushKey)),
          );
        return (
          <div
            key={col.key}
            className="bg-op-surface rounded-2xl border border-op-border flex flex-col min-h-[70vh]"
          >
            <div className="px-4 py-3 border-b border-op-border flex items-center justify-between">
              <div className="font-display text-lg">{tr(col.labelKey)}</div>
              <div className="font-mono text-xs text-op-muted tabular">
                {rows.length.toString().padStart(2, "0")}
              </div>
            </div>
            <ul className="p-3 space-y-3 overflow-auto">
              {rows.map(({ round: r, colItems }) => {
                const isReadyCol = col.key === "ready";
                const isPlacedCol = col.key === "placed";
                const isKitchenCol = col.key === "in_kitchen";
                const mode = r.order.servingMode;
                // "Fuertes juntos": mains wait for every main to be ready.
                // Non-mains (starters, drinks, sides, desserts) go out
                // as ready. Rounds without any main item fall back to
                // plain as-ready behaviour.
                const mainItems = r.items.filter(
                  (i) => i.categoryKind === "main",
                );
                const fuertesJuntos =
                  mode === "together" && mainItems.length > 0;
                const mainsAllReady =
                  !fuertesJuntos ||
                  mainItems.every(
                    (i) => effectiveItemStatus(i) === "ready",
                  );
                const colUnserved = colItems.filter(
                  (i) => !i.servedAt && !pendingServed.has(i.id),
                );
                const colServeable = colUnserved.filter(
                  (i) =>
                    !(
                      fuertesJuntos &&
                      i.categoryKind === "main" &&
                      !mainsAllReady
                    ),
                );
                const itemIds = colItems.map((i) => i.id);
                const isPartial = colItems.length < r.items.length;
                return (
                  <li
                    key={r.id + "-" + col.key}
                    className={"rounded-xl border-2 bg-op-bg p-3 " + col.tint}
                  >
                    <div className={"flex items-center justify-between gap-2"+(r.order.isRappi?" flex-wrap":"")}>
                      <RoundHeading
                        round={r}
                        serviceMode={serviceMode}
                      />
                      <div className="flex items-center gap-1.5 shrink-0">
                        {r.order.orderType === "pickup" && (
                          <span className="font-mono text-[9px] tracking-wider uppercase text-terracotta bg-terracotta/10 px-1.5 py-0.5 rounded">
                            {tr("badgePickup")}
                          </span>
                        )}
                        {fuertesJuntos && (
                          <span className="font-mono text-[9px] tracking-wider uppercase text-terracotta bg-terracotta/10 px-1.5 py-0.5 rounded">
                            {tr("badgeMainsTogether")}
                          </span>
                        )}
                        {r.order.orderType === "pickup" && r.order.readyEta && !isReadyCol && (
                          <EtaBadge readyEta={r.order.readyEta} nowMs={nowMs} />
                        )}
                        {isReadyCol && r.readyAt ? (
                          <PassTimer readyAt={r.readyAt} nowMs={nowMs} />
                        ) : (
                          <AgeTimer placedAt={r.placedAt} nowMs={nowMs} />
                        )}
                      </div>
                    </div>

                    {/* Quién montó la ronda (mesero, administrador…): debajo
                        de la mesa y el código, un punto más grande que el
                        encabezado para leerlo desde el pase. El nombre del
                        comensal sigue yendo por plato. */}
                    {r.order.isRappi && <p className="mt-2 text-xs text-op-muted">{trRappi("kitchenManaged")}</p>}
                    <PlacedByLine
                      name={r.placedByName}
                      role={r.placedByRole}
                      className="mt-1 text-xs font-semibold tracking-wide uppercase text-op-muted truncate"
                    />

                    {isPartial && (
                      <div className="mt-1 font-mono text-[9px] tracking-wider uppercase text-op-muted">
                        {tr("partialCount", {
                          shown: colItems.length,
                          total: r.items.length,
                        })}
                      </div>
                    )}

                    <ul className="mt-2 space-y-2">
                      {colItems.map((i) => {
                        const status = effectiveItemStatus(i);
                        const served =
                          !!i.servedAt || pendingServed.has(i.id);
                        const heldByMains =
                          fuertesJuntos &&
                          i.categoryKind === "main" &&
                          !mainsAllReady;
                        const canServe =
                          status === "ready" && !heldByMains;
                        const advancePending = pendingKitchen.has(i.id);
                        return (
                          <li key={i.id} className="text-sm">
                            <ItemRow
                              item={i}
                              status={status}
                              served={served}
                              canServe={canServe}
                              advancePending={advancePending}
                              showCountdown={
                                boardMode === "bar" &&
                                status === "in_kitchen"
                              }
                              nowMs={nowMs}
                              rappiManaged={r.order.isRappi}
                              cancelLocked={cancellationRequiresAdmin(viewerRole, {
                                ...i,
                                kitchenStatus: status,
                                servedAt: served ? i.servedAt ?? new Date(nowMs).toISOString() : null,
                              }, r.order.tableKind)}
                              cancelOpen={cancellingKey === i.id}
                              onCancelOpen={() => setCancellingKey(i.id)}
                              onCancelClose={() => setCancellingKey(null)}
                              onCancelConfirm={(reason, markUnavailable) =>
                                cancelItem(i.id, reason, markUnavailable)
                              }
                              onAdvance={() => {
                                if (advancePending) return;
                                const to = NEXT_STATUS[status];
                                if (to) advanceItems([i.id], to);
                              }}
                              onToggleServed={() =>
                                toggleServed(i.id, !served)
                              }
                            />
                          </li>
                        );
                      })}
                    </ul>

                    {colItems.length > 1 && (
                      <div className="mt-3 flex gap-2 flex-wrap">
                        {isPlacedCol && (
                          <button
                            onClick={() => advanceItems(itemIds, "in_kitchen")}
                            className="flex-1 min-w-[120px] h-8 rounded-lg bg-ink text-bone text-xs font-medium"
                          >
                            {tr("startN", { count: colItems.length })}
                          </button>
                        )}
                        {isKitchenCol && (
                          <button
                            onClick={() => advanceItems(itemIds, "ready")}
                            className="flex-1 min-w-[120px] h-8 rounded-lg bg-ok text-bone text-xs font-medium"
                          >
                            {tr("markNReady", { count: colItems.length })}
                          </button>
                        )}
                        {isReadyCol && colServeable.length > 1 && (
                          <button
                            onClick={() => serveItems(colServeable)}
                            className="flex-1 min-w-[120px] h-8 rounded-lg bg-ink text-bone text-xs font-medium"
                          >
                            {tr("serveN", { count: colServeable.length })}
                          </button>
                        )}
                      </div>
                    )}
                    {isReadyCol && (
                      <div className="mt-2 flex justify-end">
                        <button
                          onClick={() => advanceItems(itemIds, "in_kitchen")}
                          className="h-7 px-2 rounded-md border border-op-border text-[11px] text-op-muted"
                        >
                          {tr("backToKitchen")}
                        </button>
                      </div>
                    )}
                  </li>
                );
              })}
              {rows.length === 0 && (
                <li className="text-sm text-op-muted px-2 py-4 text-center">
                  {tr("empty")}
                </li>
              )}
            </ul>
          </div>
        );
      })}
    </div>
  );

  return (
    <>
      {/* Pitido agudo cuando entra un pedido nuevo (ronda nunca vista en
          esta página) + control para activarlo/silenciarlo y probarlo. */}
      {rappi && <RappiCancellations slug={tenantSlug} station={boardMode} sub={barSubStation}/>}
      <NewOrderChime
        board={boardMode}
        itemIds={rounds.flatMap((r) => r.items.map((i) => i.id))}
        scope={soundScope}
        actions={
          // El rol bar sólo ve la acción en su estación; cocina sigue reservada.
          canServeAll(viewerRole, boardMode) ? (
            <ServeAllControl
              station={boardMode}
              serviceMode={serviceMode}
              subStation={boardMode === "bar" ? barSubStation : null}
              targets={collectServeAllTargets(rounds, pendingServed)}
              onServeAll={serveAll}
            />
          ) : undefined
        }
      />
      {board}
    </>
  );
}

function ItemRow({
  item,
  status,
  served,
  canServe,
  advancePending,
  showCountdown,
  nowMs,
  cancelOpen,
  rappiManaged,
  cancelLocked,
  onCancelOpen,
  onCancelClose,
  onCancelConfirm,
  onAdvance,
  onToggleServed,
}: {
  item: Item;
  status: KitchenStatus;
  served: boolean;
  canServe: boolean;
  advancePending: boolean;
  showCountdown: boolean;
  nowMs: number;
  cancelOpen: boolean;
  rappiManaged?: boolean;
  cancelLocked: boolean;
  onCancelOpen: () => void;
  onCancelClose: () => void;
  onCancelConfirm: (reason: string, markUnavailable: boolean) => Promise<void>;
  onAdvance: () => void;
  onToggleServed: () => void;
}) {
  const tr = useTranslations("kitchen");
  return (
    <>
    <div className="flex items-start gap-2 py-0.5">
      <AdvanceControl
        status={status}
        pending={advancePending}
        onAdvance={onAdvance}
      />
      <div className="flex-1 min-w-0 pt-0.5">
        <div className="flex items-start justify-between gap-2">
          <div
            className={
              "flex-1 text-sm " + (served ? "line-through text-op-muted" : "")
            }
          >
            <span className="font-mono">{item.qty}×</span> {item.name}
            {item.expediteRequestedAt && !served && (
              // 🔥 = "el mesero pidió apurar este plato". Línea propia
              // debajo del nombre para que el pill no se parta al
              // wrappear (antes "🔥" quedaba al final del nombre y
              // "APURAR" caía con su rounded background en línea
              // separada — se veía como dos cosas distintas).
              // inline-flex + w-fit lo mantiene en un solo pill.
              <div className="mt-1">
                <span
                  className="inline-flex items-center gap-1 w-fit font-mono text-[10px] tracking-wider uppercase text-terracotta bg-terracotta/15 px-1.5 py-0.5 rounded"
                  title={tr("expediteTitle", {
                    time: new Date(item.expediteRequestedAt).toLocaleTimeString(
                      "es-CO",
                      { hour: "2-digit", minute: "2-digit" },
                    ),
                  })}
                >
                  <span aria-hidden>{"🔥"}</span>
                  <span>{tr("expediteRush")}</span>
                </span>
              </div>
            )}
            {item.modifiers.length > 0 && (
              // One line per modifier group ("Adición: Carne, Pollo") —
              // far easier to scan from a kitchen pass than a single
              // run-on " · "-joined string.
              <div
                className={
                  "mt-1 text-xs space-y-0.5 " +
                  (served ? "text-op-muted/70" : "text-op-muted")
                }
              >
                {item.modifiers.map((g, i) => (
                  <div key={i}>
                    {"- "}
                    {g}
                  </div>
                ))}
              </div>
            )}
          </div>
          {item.guestName && (
            <span className="shrink-0 font-mono text-[10px] tracking-wider uppercase text-terracotta bg-terracotta/10 px-1.5 py-0.5 rounded">
              {item.guestName}
            </span>
          )}
        </div>
        {item.notes && (
          <div
            className={
              "text-xs italic mt-0.5 " +
              (served ? "text-op-muted/80" : "text-terracotta")
            }
          >
            {"“"}
            {item.notes}
            {"”"}
          </div>
        )}
        {showCountdown && item.preparationStartedAt && (
          <Countdown
            startedAt={item.preparationStartedAt}
            prepMinutes={item.prepMinutesSnapshot}
            nowMs={nowMs}
          />
        )}
      </div>
      {canServe && (
        <ServeControl served={served} onToggle={onToggleServed} />
      )}
    </div>
    {/* Cancelar POR PRODUCTO: cada plato tiene su propio control (presets +
        motivo + "no disponible"). Los ya servidos no se cancelan acá. */}
    {!served && !rappiManaged && cancelLocked && (
      <p className="mt-1 text-[11px] leading-snug text-op-muted">
        {tr("preparedCancellationAdminOnly")}
      </p>
    )}
    {!served && !rappiManaged && !cancelLocked && (
      <CancelControl
        cardKey={item.id}
        open={cancelOpen}
        onOpen={onCancelOpen}
        onClose={onCancelClose}
        onConfirm={onCancelConfirm}
      />
    )}
    </>
  );
}

/**
 * Visible countdown for a bar item that's currently being prepared.
 * Re-renders every second via local ticker; when the time runs out the
 * board's auto-advance effect flips the item to ready and this row
 * disappears from the column.
 */
function Countdown({
  startedAt,
  prepMinutes,
  nowMs,
}: {
  startedAt: string;
  prepMinutes: number;
  // Reloj compartido del tablero (corregido contra el servidor), actualizado
  // cada segundo por el board. No usamos un interval propio acá para que el
  // contador no se desincronice del auto-listo ni dependa del reloj local.
  nowMs: number;
}) {
  const tr = useTranslations("kitchen");
  const totalMs = prepMinutes * 60_000;
  const elapsedMs = Math.max(0, nowMs - new Date(startedAt).getTime());
  const remainingMs = Math.max(0, totalMs - elapsedMs);
  const mins = Math.floor(remainingMs / 60_000);
  const secs = Math.floor((remainingMs % 60_000) / 1000);
  // Visual urgency: green > 50%, amber > 20%, red below.
  const pct = totalMs > 0 ? remainingMs / totalMs : 0;
  const tint =
    pct > 0.5
      ? "text-ok bg-ok/10"
      : pct > 0.2
        ? "text-[#8F6828] bg-[#C98A2E]/15"
        : "text-danger bg-danger/10";
  return (
    <div
      className={
        "mt-1 inline-flex items-center gap-1.5 px-2 py-0.5 rounded font-mono text-[11px] tabular " +
        tint
      }
    >
      <span aria-hidden>{"⏱"}</span>
      <span>
        {remainingMs > 0
          ? `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`
          : tr("countdownDone")}
      </span>
    </div>
  );
}

function AdvanceControl({
  status,
  pending,
  onAdvance,
}: {
  status: KitchenStatus;
  pending: boolean;
  onAdvance: () => void;
}) {
  const tr = useTranslations("kitchen");
  // Action-oriented label so the cook reads what tapping will DO,
  // not the current state of the item.
  if (status === "placed") {
    return (
      <button
        type="button"
        onClick={onAdvance}
        disabled={pending}
        className="shrink-0 w-[88px] h-9 rounded-lg bg-ink text-bone text-[11px] font-medium uppercase tracking-wider inline-flex items-center justify-center gap-1 active:scale-95 transition-transform disabled:opacity-50"
        title={tr("startCooking")}
      >
        <PlayIcon /> {tr("start")}
      </button>
    );
  }
  if (status === "in_kitchen") {
    return (
      <button
        type="button"
        onClick={onAdvance}
        disabled={pending}
        className="shrink-0 w-[88px] h-9 rounded-lg bg-[#C98A2E]/15 border border-[#C98A2E]/55 text-[#7F5A1F] text-[11px] font-medium uppercase tracking-wider inline-flex items-center justify-center gap-1 active:scale-95 transition-transform hover:bg-[#C98A2E]/25 disabled:opacity-50"
        title={tr("markReady")}
      >
        <CheckIcon /> {tr("ready")}
      </button>
    );
  }
  // ready — no further advance; show a static pill so layout stays aligned.
  return (
    <span
      aria-label={tr("ready")}
      className="shrink-0 w-[88px] h-9 rounded-lg bg-[#2E6B4C]/12 border border-[#2E6B4C]/40 text-[#1E5339] text-[11px] font-medium uppercase tracking-wider inline-flex items-center justify-center gap-1"
    >
      <CheckIcon /> {tr("ready")}
    </span>
  );
}

/**
 * Encabezado de una tarjeta del tablero: QUIÉN la pidió.
 *
 * Cuando hay un nombre —el que captura la caja en el POS de mostrador, o el
 * de un pedido de recogida— va de TITULAR, grande, porque es lo que el
 * cocinero lee a dos metros y lo que grita al entregar. Sin nombre queda el
 * código corto, apagado, para que se note que nadie lo dio. Una mesa del
 * salón sigue como estaba: una sola línea pequeña con su número.
 */
function RoundHeading({
  round,
  serviceMode,
}: {
  round: Round;
  serviceMode: "table" | "counter";
}) {
  const tr = useTranslations("kitchen");
  const code = displayOrderCode(round.order.shortCode);
  const place = orderPlace({
    tableNumber: round.order.tableNumber,
    tableKind: round.order.tableKind,
    orderType: round.order.orderType,
    customerName: round.order.customerName,
    pickupName: round.order.pickupName,
    shortCode: round.order.shortCode,
  });
  // En una columna angosta, pasar los tiempos a otra fila antes que
  // recortar el identificador que necesita la estación para despachar.
  if (round.order.isRappi && round.order.pickupName) {
    return <strong data-rappi-code className="text-lg text-op-text leading-tight [overflow-wrap:anywhere]">
      {round.order.pickupName}
    </strong>;
  }
  if (place.kind === "pickup") {
    return (
      <div className="font-mono text-[11px] tracking-wider text-op-muted uppercase truncate">
        {tr("pickupLabel", { name: place.call.name })}
      </div>
    );
  }
  if (place.kind === "table") {
    return (
      <div className="font-mono text-[11px] tracking-wider text-op-muted uppercase truncate">
        {serviceMode === "counter"
          ? tr("orderLabel", { code, seq: round.seq })
          : tr("tableLabel", { code, number: place.number, seq: round.seq })}
      </div>
    );
  }
  const meta = tr("counterMeta", { code, seq: round.seq });
  return (
    <div className="min-w-0">
      <div
        className={
          "text-xl font-semibold leading-tight truncate " +
          (place.call.named ? "text-op-text" : "font-mono text-op-muted")
        }
        title={place.call.named ? place.call.name : round.order.shortCode}
      >
        {place.call.name}
      </div>
      <div className="font-mono text-[10px] tracking-wider text-op-muted uppercase truncate">
        {meta}
      </div>
    </div>
  );
}

function ServeControl({
  served,
  onToggle,
}: {
  served: boolean;
  onToggle: () => void;
}) {
  const tr = useTranslations("kitchen");
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={served}
      className={
        "shrink-0 w-[88px] h-9 rounded-lg text-[11px] font-medium uppercase tracking-wider inline-flex items-center justify-center gap-1 active:scale-95 transition-transform border " +
        (served
          ? "bg-ok border-ok text-bone"
          : "bg-op-surface border-op-border text-op-text hover:border-ok hover:bg-ok/5")
      }
      title={served ? tr("serveRemove") : tr("serveMark")}
    >
      {served ? <CheckIcon /> : <CircleIcon />}
      {served ? tr("served") : tr("serve")}
    </button>
  );
}

function PlayIcon() {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden
    >
      <path d="M8 5v14l11-7z" />
    </svg>
  );
}
function CheckIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M5 12l5 5L20 7" />
    </svg>
  );
}
function CircleIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      aria-hidden
    >
      <circle cx="12" cy="12" r="8" />
    </svg>
  );
}

function AgeTimer({ placedAt, nowMs }: { placedAt: string; nowMs: number }) {
  const tr = useTranslations("kitchen");
  const mins = Math.floor((nowMs - new Date(placedAt).getTime()) / 60000);
  const tint =
    mins >= 15 ? "text-danger" : mins >= 8 ? "text-[#C98A2E]" : "text-op-muted";
  return (
    <span className={"font-mono text-xs tabular " + tint}>
      {mins < 1 ? tr("ageUnderMinute") : tr("ageMinutes", { mins })}
    </span>
  );
}

function EtaBadge({ readyEta, nowMs }: { readyEta: string; nowMs: number }) {
  // Shows the customer-promised ETA so the cook can pace against it.
  // Red once we're past it — that's the signal to push the order.
  const tr = useTranslations("kitchen");
  const mins = Math.round((new Date(readyEta).getTime() - nowMs) / 60000);
  const late = mins < 0;
  const tint = late
    ? "text-danger border-danger/40 bg-danger/10"
    : mins <= 3
      ? "text-[#C98A2E] border-[#C98A2E]/40 bg-[#C98A2E]/10"
      : "text-op-muted border-op-border bg-op-bg";
  return (
    <span
      className={
        "font-mono text-[9px] tracking-wider uppercase px-1.5 py-0.5 rounded border tabular " +
        tint
      }
    >
      {late ? tr("etaLate", { mins: Math.abs(mins) }) : tr("eta", { mins })}
    </span>
  );
}

// Quick-pick motives. Tapping one cancels the round immediately with the
// preset text + the right "mark unavailable" intent. Easy to extend.
// `labelKey` resolves to the `kitchen` namespace at render time; the resolved
// label doubles as the cancellation reason sent to the API.
const CANCEL_PRESETS: { labelKey: string; markUnavailable: boolean }[] = [
  { labelKey: "cancelPresetUnavailable", markUnavailable: true },
];

function CancelControl({
  cardKey,
  open,
  onOpen,
  onClose,
  onConfirm,
}: {
  cardKey: string;
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  onConfirm: (reason: string, markUnavailable: boolean) => Promise<void>;
}) {
  const tr = useTranslations("kitchen");
  const [reason, setReason] = useState("");
  const [markUnavailable, setMarkUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement | null>(null);

  // Auto-focus when the form opens so the cook can start typing the
  // motivo immediately — matches the spec ("que se ponga el cursor
  // automaticamente en el campo para escribir el motivo").
  useEffect(() => {
    if (open) {
      // setTimeout so the textarea actually exists in the DOM before we
      // try to focus it (the parent state flip + paint).
      const t = setTimeout(() => ref.current?.focus(), 0);
      return () => clearTimeout(t);
    }
  }, [open]);
  const [previousOpen, setPreviousOpen] = useState(open);
  if (previousOpen !== open) {
    setPreviousOpen(open);
    setReason("");
    setMarkUnavailable(false);
    setErr(null);
  }

  if (!open) {
    return (
      <div className="mt-2 flex justify-end">
        <button
          type="button"
          onClick={onOpen}
          className="h-7 px-2 rounded-md border border-danger/30 text-[11px] text-danger hover:bg-danger/5"
          title={tr("cancelTitle")}
        >
          {tr("cancel")}
        </button>
      </div>
    );
  }

  const trimmed = reason.trim();
  const canSubmit = trimmed.length >= 3 && !busy;

  async function submit() {
    if (!canSubmit) return;
    setBusy(true);
    setErr(null);
    try {
      await onConfirm(trimmed, markUnavailable);
    } catch (e) {
      setErr(e instanceof Error ? e.message : tr("cancelError"));
    } finally {
      setBusy(false);
    }
  }

  // One-tap cancel with a canned reason. Each preset declares whether the
  // dish should also be flipped to unavailable on the menu — for example
  // "No está disponible" obviously yes, but a future "Cliente cambió de
  // opinión" preset would not. The resolved label doubles as the reason.
  async function submitPreset(preset: {
    labelKey: string;
    markUnavailable: boolean;
  }) {
    if (busy) return;
    setBusy(true);
    setErr(null);
    try {
      await onConfirm(tr(preset.labelKey), preset.markUnavailable);
    } catch (e) {
      setErr(e instanceof Error ? e.message : tr("cancelError"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      // The cardKey is here mostly for future-proofing tooling — it makes
      // each cancellation block uniquely addressable in tests.
      data-card-key={cardKey}
      className="mt-3 rounded-lg border border-danger/30 bg-danger/5 p-2"
    >
      <div className="flex flex-wrap gap-1.5 mb-2">
        {CANCEL_PRESETS.map((p) => (
          <button
            key={p.labelKey}
            type="button"
            onClick={() => submitPreset(p)}
            disabled={busy}
            className="h-7 px-2.5 rounded-full bg-danger/15 text-danger text-[11px] font-medium hover:bg-danger/25 disabled:opacity-50"
            title={
              p.markUnavailable
                ? tr("cancelPresetTitleUnavailable", { label: tr(p.labelKey) })
                : tr(p.labelKey)
            }
          >
            {tr(p.labelKey)}
          </button>
        ))}
      </div>
      <label className="block">
        <span className="font-mono text-[9px] tracking-wider uppercase text-danger">
          {tr("cancelOtherReason")}
        </span>
        <textarea
          ref={ref}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          onKeyDown={(e) => {
            // Cmd/Ctrl + Enter to submit so the operator doesn't have to
            // reach for the mouse.
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              submit();
            } else if (e.key === "Escape") {
              e.preventDefault();
              onClose();
            }
          }}
          rows={2}
          maxLength={240}
          placeholder={tr("cancelPlaceholder")}
          className="mt-1 w-full text-sm px-2 py-1.5 rounded border border-danger/40 bg-op-surface focus:outline-none focus:border-danger"
        />
      </label>
      <label className="mt-2 flex items-start gap-2 text-[12px] text-op-text cursor-pointer">
        <input
          type="checkbox"
          checked={markUnavailable}
          onChange={(e) => setMarkUnavailable(e.target.checked)}
          disabled={busy}
          className="mt-0.5 accent-danger"
        />
        <span>{tr("cancelMarkUnavailable")}</span>
      </label>
      {err && <div className="mt-1 text-[11px] text-danger">{err}</div>}
      <div className="mt-2 flex justify-end gap-2">
        <button
          type="button"
          onClick={onClose}
          disabled={busy}
          className="h-7 px-3 rounded-md text-[11px] text-op-muted hover:text-op-text disabled:opacity-50"
        >
          {tr("cancelGoBack")}
        </button>
        <button
          type="button"
          onClick={submit}
          disabled={!canSubmit}
          className="h-7 px-3 rounded-md text-[11px] font-medium bg-danger text-bone disabled:opacity-50"
        >
          {busy ? tr("cancelling") : tr("cancelConfirm")}
        </button>
      </div>
    </div>
  );
}

function PassTimer({ readyAt, nowMs }: { readyAt: string; nowMs: number }) {
  const tr = useTranslations("kitchen");
  const mins = Math.floor((nowMs - new Date(readyAt).getTime()) / 60000);
  const tint =
    mins >= 5 ? "text-danger" : mins >= 2 ? "text-[#C98A2E]" : "text-ok";
  return (
    <span className={"font-mono text-xs tabular " + tint}>
      {mins < 1 ? tr("passNow") : tr("passAgo", { mins })}
    </span>
  );
}
