"use client";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@/i18n/config";
import { formatDate, formatMoney } from "@/lib/format";
import { formatBaseQty } from "@/lib/erp/units";
import { KIND_LABEL_KEYS, WASTE_REASON_KEYS, type LedgerHead, type MovementDocumentRef, type MovementRow } from "./types";

const DOCUMENT_KEYS: Record<MovementDocumentRef["type"], string> = {
  purchase_order: "insMovDocPurchaseOrder",
  credit_note: "insMovDocCreditNote",
  order: "insMovDocOrder",
  count: "insMovDocCount",
  production: "insMovDocProduction",
};

/**
 * Historial de movimientos, del más reciente al más antiguo, de a 30 con
 * cursor: siempre dice cuántos hay cargados y si quedan más (nada se corta en
 * silencio). Lo usan la pestaña Movimientos de Inventario (`variant="tab"`,
 * todos los insumos) y el panel «Movimientos» de Insumos (`variant="ledger"`:
 * un insumo, con el saldo después de cada movimiento y su documento).
 *
 * Cambiar de insumo o de tipo se hace con `key` (vuelve a empezar); `version`
 * recarga lo ya visto sin vaciar la lista.
 */
export function MovementList({
  variant,
  ingredientId,
  kind = null,
  version = 0,
  currency,
  emptyText,
  onHead,
  onRows,
}: {
  variant: "tab" | "ledger";
  ingredientId: string | null;
  kind?: string | null;
  version?: number;
  currency: string;
  emptyText: string;
  /** Kardex: el insumo y su existencia, tal como los devolvió el servidor. */
  onHead?: (head: LedgerHead) => void;
  /** Avisa qué filas hay cargadas (la pestaña nombra al insumo filtrado). */
  onRows?: (rows: MovementRow[]) => void;
}) {
  const t = useTranslations("opErp");
  const locale = useLocale() as Locale;
  const ledger = variant === "ledger";
  const [movements, setMovements] = useState<MovementRow[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  // Falló «Cargar más»: lo ya cargado se queda y el reintento va junto al paginador.
  const [moreError, setMoreError] = useState(false);
  const [retry, setRetry] = useState(0);

  const query = (cursor?: string) => {
    const params = new URLSearchParams();
    if (ingredientId) params.set("ingredientId", ingredientId);
    if (kind) params.set("kind", kind);
    if (ledger) params.set("ledger", "1");
    if (cursor) params.set("cursor", cursor);
    return `/api/operator/stock/movements${params.size ? `?${params}` : ""}`;
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch(query());
        if (!r.ok) throw new Error("load_failed");
        const j = await r.json();
        if (cancelled) return;
        const rows = (j.movements ?? []) as MovementRow[];
        setMovements(rows);
        setNextCursor(j.nextCursor ?? null);
        setError(false);
        onRows?.(rows);
        if (j.ingredient) onHead?.(j.ingredient as LedgerHead);
      } catch {
        if (!cancelled) setError(true);
      }
    })();
    return () => {
      cancelled = true;
    };
    // `query`, `onRows` y `onHead` cambian en cada render; lo que decide la carga es esto.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ingredientId, kind, ledger, version, retry]);

  async function loadMore() {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    setMoreError(false);
    try {
      const r = await fetch(query(nextCursor));
      if (!r.ok) throw new Error("load_failed");
      const j = await r.json();
      const rows = [...(movements ?? []), ...((j.movements ?? []) as MovementRow[])];
      setMovements(rows);
      setNextCursor(j.nextCursor ?? null);
      onRows?.(rows);
    } catch {
      setMoreError(true);
    }
    setLoadingMore(false);
  }

  const kindLabel = (m: MovementRow) => {
    const labelKey = KIND_LABEL_KEYS[m.kind];
    const reasonKey = m.wasteReason ? WASTE_REASON_KEYS[m.wasteReason] : null;
    return (labelKey ? t(labelKey) : m.kind) + (reasonKey ? ` · ${t(reasonKey)}` : "");
  };
  const noteText = (m: MovementRow) => (m.note === "inventory_tracking_disabled" ? t("stockResetMovementNote") : m.note);
  const qtyText = (m: MovementRow) => (m.qtyBase >= 0 ? "+" : "−") + formatBaseQty(Math.abs(m.qtyBase), m.ingredient.measureKind, locale);
  const valueText = (m: MovementRow) => (m.valueCents >= 0 ? "+" : "−") + formatMoney(Math.abs(m.valueCents), { currency, locale });
  const balanceText = (m: MovementRow) => {
    const balance = m.balanceAfterBase;
    if (balance == null) return null;
    return (balance < 0 ? "−" : "") + formatBaseQty(Math.abs(balance), m.ingredient.measureKind, locale);
  };
  const documentLabel = (doc: MovementDocumentRef) =>
    t(DOCUMENT_KEYS[doc.type], { ref: doc.ref ?? "", date: doc.date ? formatDate(doc.date, { locale, timeStyle: undefined }) : "" });

  return (
    <div className="mp-inv-card">
      {error ? (
        <div role={ledger ? "alert" : undefined} className="p-6 text-sm text-danger">
          {t("errLoadFailed")}{" "}
          <button type="button" onClick={() => { setError(false); setMovements(null); setRetry((n) => n + 1); }} className="underline">
            {t("retry")}
          </button>
        </div>
      ) : movements === null ? (
        <div role={ledger ? "status" : undefined} className="py-8 text-center text-sm text-op-muted">{t("loading")}</div>
      ) : movements.length === 0 ? (
        <div className="p-8 text-center text-sm text-op-muted">{emptyText}</div>
      ) : (
        <>
          <div className="mp-inv-summary">
            <span>{t(nextCursor ? "movLoadedSome" : "movLoadedAll", { count: movements.length })}</span>
          </div>

          {ledger ? (
            // Kardex: una tarjeta por movimiento, en el panel angosto y en el celular.
            <ul className="divide-y divide-op-border" aria-label={t("insMovListLabel")}>
              {movements.map((m) => {
                const isIn = m.qtyBase >= 0;
                const note = noteText(m);
                const balance = balanceText(m);
                const doc = m.document ?? null;
                return (
                  <li key={m.id} data-movement-row={m.id} className="px-4 py-2.5">
                    <div className="flex items-start gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-medium break-words">{kindLabel(m)}</div>
                        {m.originName && <p className="mt-0.5 text-xs text-op-muted [overflow-wrap:anywhere]">
                          {t("insMovOrigin", { name: m.originName })}
                        </p>}
                        <div className="mt-0.5 text-xs text-op-muted">
                          <span className="whitespace-nowrap">{formatDate(m.createdAt, { locale })}</span>
                          {m.createdBy?.name && <span className="break-words">{" · "}{m.createdBy.name}</span>}
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <div className={"text-sm font-medium tabular-nums whitespace-nowrap " + (isIn ? "text-ok" : "text-danger")} data-movement-qty>{qtyText(m)}</div>
                        <div className="mt-0.5 text-xs text-op-muted tabular-nums whitespace-nowrap">{valueText(m)}</div>
                      </div>
                    </div>
                    {(doc || balance) && (
                      <div className="mt-1 flex items-baseline justify-between gap-3 text-xs">
                        <span className="min-w-0 break-words text-op-muted">
                          {doc && (doc.href
                            ? <a href={doc.href} className="underline underline-offset-2 hover:text-ink">{documentLabel(doc)}</a>
                            : documentLabel(doc))}
                        </span>
                        {balance && (
                          <span className="shrink-0 whitespace-nowrap text-op-muted" data-movement-balance>
                            {t("insMovBalance")}{" "}
                            <b className={"tabular-nums font-medium " + ((m.balanceAfterBase ?? 0) < 0 ? "text-danger" : "text-op-text")}>{balance}</b>
                          </span>
                        )}
                      </div>
                    )}
                    {note && <div className="mt-1 text-xs text-op-muted break-words">{note}</div>}
                  </li>
                );
              })}
            </ul>
          ) : (
            <>
              {/* Escritorio: tabla de una línea por movimiento. */}
              <div className="@container hidden md:block overflow-x-auto">
                <table className="mp-inv-table">
                  <thead>
                    <tr>
                      <th scope="col" className="text-left mp-inv-sticky">{t("movColItem")}</th>
                      <th scope="col" className="text-left">{t("movColDate")}</th>
                      <th scope="col" className="text-left">{t("movColKind")}</th>
                      <th scope="col" className="text-right">{t("movColQty")}</th>
                      <th scope="col" className="text-right">{t("movColValue")}</th>
                      <th scope="col" className="text-left hidden @4xl:table-cell">{t("movColBy")}</th>
                      <th scope="col" className="text-left hidden @3xl:table-cell mp-inv-greedy">{t("movColNote")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {movements.map((m) => {
                      const isIn = m.qtyBase >= 0;
                      const note = noteText(m);
                      return (
                        <tr key={m.id}>
                          <td className="mp-inv-sticky">
                            <span className="mp-inv-name block max-w-[14rem] truncate" title={m.ingredient.name}>{m.ingredient.name}</span>
                          </td>
                          <td className="text-op-muted tabular-nums">{formatDate(m.createdAt, { locale })}</td>
                          <td>
                            <span className="block max-w-[16rem] truncate" title={kindLabel(m)}>{kindLabel(m)}</span>
                            {/* Tarjeta angosta: sin columna de notas, la nota va debajo del tipo. */}
                            {note && <span className="@3xl:hidden block max-w-[16rem] truncate text-xs text-op-muted" title={note}>{note}</span>}
                          </td>
                          <td className={"text-right tabular-nums font-medium " + (isIn ? "text-ok" : "text-danger")}>{qtyText(m)}</td>
                          <td className="text-right tabular-nums text-op-muted">{valueText(m)}</td>
                          <td className="hidden @4xl:table-cell text-op-muted">
                            <span className="block max-w-[10rem] truncate">{m.createdBy?.name ?? "—"}</span>
                          </td>
                          <td className="hidden @3xl:table-cell text-op-muted mp-inv-greedy">
                            <span className="block truncate" title={note ?? undefined}>{note ?? "—"}</span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Celular: tarjetas de dos líneas. */}
              <ul className="md:hidden divide-y divide-op-border">
                {movements.map((m) => {
                  const isIn = m.qtyBase >= 0;
                  const note = noteText(m);
                  return (
                    <li key={m.id} className="px-4 py-2.5">
                      <div className="flex items-center gap-3">
                        <div className="min-w-0 flex-1">
                          <div className="mp-inv-name truncate text-sm">{m.ingredient.name}</div>
                          <div className="mt-0.5 truncate text-xs text-op-muted">
                            {[formatDate(m.createdAt, { locale }), kindLabel(m), m.createdBy?.name ?? null].filter(Boolean).join(" · ")}
                          </div>
                        </div>
                        <div className="text-right shrink-0">
                          <div className={"text-sm font-medium tabular-nums " + (isIn ? "text-ok" : "text-danger")}>{qtyText(m)}</div>
                          <div className="mt-0.5 text-xs text-op-muted tabular-nums">{valueText(m)}</div>
                        </div>
                      </div>
                      {note && <div className="mt-1 text-xs text-op-muted">{note}</div>}
                    </li>
                  );
                })}
              </ul>
            </>
          )}

          {nextCursor && (
            <div className="mp-pager">
              {moreError
                ? <span role="alert" className="mp-pager__info text-danger">{t("errLoadFailed")}</span>
                : <span className="mp-pager__info">{t("movLoadedSome", { count: movements.length })}</span>}
              <button type="button" onClick={loadMore} disabled={loadingMore} className="mp-btn mp-btn--secondary mp-btn--sm">
                {loadingMore ? t("loading") : t(moreError ? "retry" : "loadMore")}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
