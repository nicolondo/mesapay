"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { formatDate } from "@/lib/format";
import type { Locale } from "@/i18n/config";
import { applyRangeSelection, selectedOutsideCount } from "@/lib/rangeSelection";
import { CHAT_PAGE_SIZE, CHAT_REFRESH_MAX } from "@/lib/whatsapp/panel/chatFilters";
import { api, displayPhone, errorCode, usePolling, type ChatPage, type ChatSummary } from "./client";
import { refreshedList } from "./clientState";
import { ConfirmDialog } from "./ConfirmDialog";
import { Hint } from "./Hint";

export type ChatFiltersState = {
  q: string;
  mode: "" | "off" | "sales" | "support";
  status: "" | "paused" | "escalated" | "opted_out" | "excluded" | "linked" | "unlinked" | "identity";
};
type BulkAction = "sales" | "support" | "off" | "exclude";
type BulkResult = { requested: number; updated: number; skipped: number; noPhone?: number };

function query(filters: ChatFiltersState, extra: { cursor?: string | null; limit?: number } = {}) {
  const params = new URLSearchParams();
  if (filters.q.trim()) params.set("q", filters.q.trim());
  if (filters.mode) params.set("mode", filters.mode);
  if (filters.status) params.set("status", filters.status);
  if (extra.cursor) params.set("cursor", extra.cursor);
  if (extra.limit) params.set("limit", String(extra.limit));
  const value = params.toString();
  return value ? `chats?${value}` : "chats";
}

const aborted = (e: unknown) => e instanceof DOMException && e.name === "AbortError";

export function ChatList({ activeId, onOpen, onProposals, refreshKey }: {
  activeId: string | null;
  onOpen: (id: string) => void;
  onProposals: (count: number) => void;
  refreshKey: number;
}) {
  const t = useTranslations("adminWhatsapp");
  const locale = useLocale() as Locale;
  const [filters, setFilters] = useState<ChatFiltersState>({ q: "", mode: "", status: "" });
  const [applied, setApplied] = useState(filters);
  const [chats, setChats] = useState<ChatSummary[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [anchor, setAnchor] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkResult, setBulkResult] = useState<string | null>(null);
  const [confirmExclude, setConfirmExclude] = useState(false);
  const [excludeError, setExcludeError] = useState<string | null>(null);
  const [review, setReview] = useState<ChatSummary | null>(null);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);
  // Cada consulta (filtros) tiene su generación: una respuesta de otra
  // generación se descarta y la petición anterior se cancela.
  const generation = useRef(0);
  const inflight = useRef<AbortController | null>(null);
  const loaded = useRef(0);

  // La búsqueda espera a que se deje de escribir; los filtros aplican al instante.
  useEffect(() => {
    const timer = setTimeout(() => setApplied(filters), filters.q === applied.q ? 0 : 300);
    return () => clearTimeout(timer);
  }, [filters, applied.q]);

  const fetchPage = useCallback(async (opts: { cursor?: string | null; limit?: number }) => {
    inflight.current?.abort();
    const controller = new AbortController();
    inflight.current = controller;
    const gen = generation.current;
    const page = await api<ChatPage>(query(applied, opts), { signal: controller.signal });
    return gen === generation.current ? page : null;
  }, [applied]);

  /** Primera carga de una consulta: empieza de cero. */
  const loadFirst = useCallback(async () => {
    try {
      const page = await fetchPage({});
      if (!page) return;
      setError(null);
      onProposals(page.proposals);
      setChats(page.chats);
      loaded.current = page.chats.length;
      setCursor(page.nextCursor);
    } catch (e) {
      if (!aborted(e)) setError(t(`errors.${errorCode(e)}`));
    }
  }, [fetchPage, onProposals, t]);

  /** Refresco: vuelve a pedir lo ya cargado (hasta un tope) y lo reemplaza. */
  const refresh = useCallback(async () => {
    const requested = Math.min(Math.max(loaded.current, CHAT_PAGE_SIZE), CHAT_REFRESH_MAX);
    const covered = loaded.current <= requested;
    try {
      const page = await fetchPage({ limit: requested });
      if (!page) return;
      setError(null);
      onProposals(page.proposals);
      setChats(current => {
        const next = refreshedList(current ?? [], page.chats, requested);
        loaded.current = next.length;
        return next;
      });
      // El cursor sólo se toma del refresco si éste cubrió todo lo cargado.
      if (covered) setCursor(page.nextCursor);
    } catch (e) {
      if (!aborted(e)) setError(t(`errors.${errorCode(e)}`));
    }
  }, [fetchPage, onProposals, t]);

  useEffect(() => {
    // Cambiar filtros vuelve a empezar desde arriba.
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      generation.current += 1;
      setChats(null); setCursor(null); loaded.current = 0;
      void loadFirst();
    });
    return () => { active = false; };
  }, [loadFirst]);
  // Un cambio hecho en el hilo (modo, exclusión, envío) refresca la lista.
  useEffect(() => {
    if (!refreshKey) return;
    let active = true;
    queueMicrotask(() => { if (active) void refresh(); });
    return () => { active = false; };
  }, [refreshKey, refresh]);
  usePolling(refresh, 10_000);
  useEffect(() => () => inflight.current?.abort(), []);

  async function loadMore() {
    if (!cursor) return;
    const gen = generation.current;
    setLoadingMore(true);
    try {
      const page = await api<ChatPage>(query(applied, { cursor }));
      if (gen !== generation.current) return; // los filtros cambiaron mientras tanto
      setChats(current => {
        const known = new Set((current ?? []).map(c => c.id));
        const next = [...(current ?? []), ...page.chats.filter(c => !known.has(c.id))];
        loaded.current = next.length;
        return next;
      });
      setCursor(page.nextCursor);
    } catch (e) {
      if (gen === generation.current) setError(t(`errors.${errorCode(e)}`));
    } finally {
      setLoadingMore(false);
    }
  }

  const order = useMemo(() => (chats ?? []).map(c => c.id), [chats]);
  const allVisibleSelected = order.length > 0 && order.every(id => selected.has(id));
  const outside = selectedOutsideCount(selected, order);

  function toggle(id: string, shift: boolean) {
    const result = applyRangeSelection(selected, order, id, anchor, shift);
    setSelected(result.selected);
    setAnchor(result.anchor);
    setBulkResult(null);
  }
  function toggleAll() {
    const next = new Set(selected);
    for (const id of order) if (allVisibleSelected) next.delete(id); else next.add(id);
    setSelected(next);
    setBulkResult(null);
  }

  async function runBulk(action: BulkAction) {
    setBulkBusy(true); setBulkResult(null); setExcludeError(null);
    try {
      const result = await api<BulkResult>("chats", { method: "POST", body: { ids: [...selected], action } });
      const summary = t("bulk.result", { updated: result.updated, skipped: result.skipped });
      setBulkResult(result.noPhone ? `${summary} ${t("bulk.noPhone", { count: result.noPhone })}` : summary);
      setSelected(new Set());
      setAnchor(null);
      setConfirmExclude(false);
      await refresh();
    } catch (e) {
      const message = t(`errors.${errorCode(e)}`);
      // Con el diálogo abierto, el error se muestra dentro del diálogo.
      if (action === "exclude") setExcludeError(message);
      else setBulkResult(message);
    } finally {
      setBulkBusy(false);
    }
  }

  async function confirmReview() {
    if (!review) return;
    setReviewBusy(true); setReviewError(null);
    try {
      await api(`chats/${review.id}`, { method: "PATCH", body: { action: "clear_identity", version: review.version, confirm: true } });
      setReview(null);
      await refresh();
    } catch (e) {
      setReviewError(t(`errors.${errorCode(e)}`));
      await refresh();
    } finally {
      setReviewBusy(false);
    }
  }

  const filtered = !!(applied.q || applied.mode || applied.status);

  return (
    <div className={`wa-list${selected.size > 0 || bulkResult ? " wa-list--bulk" : ""}`}>
      <div className="wa-list-tools" role="search">
        <label className="sr-only" htmlFor="wa-search">{t("list.search")}</label>
        <input id="wa-search" type="search" className="wa-input wa-search" placeholder={t("list.searchPlaceholder")}
          value={filters.q} onChange={e => setFilters(f => ({ ...f, q: e.target.value }))} autoComplete="off" />
        <div className="wa-filters">
          <label className="sr-only" htmlFor="wa-mode">{t("list.modeFilter")}</label>
          <select id="wa-mode" className="wa-input" value={filters.mode} onChange={e => setFilters(f => ({ ...f, mode: e.target.value as ChatFiltersState["mode"] }))}>
            <option value="">{t("list.allModes")}</option>
            <option value="off">{t("mode.off")}</option>
            <option value="sales">{t("mode.sales")}</option>
            <option value="support">{t("mode.support")}</option>
          </select>
          <label className="sr-only" htmlFor="wa-status">{t("list.statusFilter")}</label>
          <select id="wa-status" className="wa-input" value={filters.status} onChange={e => setFilters(f => ({ ...f, status: e.target.value as ChatFiltersState["status"] }))}>
            <option value="">{t("list.allStatuses")}</option>
            <option value="paused">{t("badge.paused")}</option>
            <option value="escalated">{t("badge.escalated")}</option>
            <option value="opted_out">{t("badge.opted_out")}</option>
            <option value="identity">{t("badge.identity")}</option>
            <option value="linked">{t("list.linked")}</option>
            <option value="unlinked">{t("list.unlinked")}</option>
            <option value="excluded">{t("badge.excluded")}</option>
          </select>
        </div>
      </div>

      {chats && chats.length > 0 && (
        <div className="wa-list-head">
          <label className="wa-check-label">
            <input type="checkbox" checked={allVisibleSelected} onChange={toggleAll} className="wa-check" />
            <span>{t("list.selectVisible")}</span>
          </label>
          <span className="text-xs text-op-muted">{t("list.hint")}</span>
        </div>
      )}

      {error && <p role="alert" className="wa-inline-error">{error}</p>}
      <div className="wa-rows-scroll">
        {chats === null && !error && (
          <ul className="wa-rows" aria-busy="true" aria-label={t("loading")}>
            {Array.from({ length: 6 }, (_, i) => <li key={i} className="wa-row wa-row--skeleton" />)}
          </ul>
        )}
        {chats?.length === 0 && (
          <div className="wa-empty">
            <p className="font-medium">{filtered ? t("list.noMatches") : t("list.emptyTitle")}</p>
            {!filtered && <p className="mt-1 text-sm text-op-muted">{t("list.emptyBody")}</p>}
          </div>
        )}
        {chats && chats.length > 0 && (
          <ul className="wa-rows" aria-label={t("list.label")}>
            {chats.map(chat => {
              const checked = selected.has(chat.id);
              const title = chat.name ?? displayPhone(chat.phoneE164) ?? t("list.unknownContact");
              return (
                <li key={chat.id} className={`wa-row${chat.id === activeId ? " wa-row--active" : ""}${checked ? " wa-row--checked" : ""}`}>
                  <input type="checkbox" className="wa-check" checked={checked}
                    aria-label={t("list.selectChat", { name: title })}
                    onClick={e => toggle(chat.id, e.shiftKey)} onChange={() => {}} />
                  <button type="button" className="wa-row-main" onClick={() => onOpen(chat.id)} aria-current={chat.id === activeId ? "true" : undefined}>
                    <span className="wa-row-top">
                      <span className="wa-row-name">{title}</span>
                      {chat.lastMessageAt && <time className="wa-row-time" dateTime={chat.lastMessageAt}>{shortDate(chat.lastMessageAt, locale)}</time>}
                    </span>
                    {chat.name && chat.phoneE164 && <span className="wa-row-phone">{displayPhone(chat.phoneE164)}</span>}
                    <span className="wa-row-preview">{chat.storage === "excluded" ? t("list.excludedPreview") : chat.preview ?? t("list.noPreview")}</span>
                    <span className="wa-row-tags">
                      <span className={`wa-chip wa-chip--${chat.mode}`}>{t(`mode.${chat.mode}`)}</span>
                      {chat.badges.filter(b => b !== "pending").map(b => (
                        <span key={b} className={`wa-chip wa-chip--${b}`}>
                          {b === "escalated" && chat.escalationCode
                            ? t("badge.escalatedReason", { reason: t(`escalation.${chat.escalationCode}`) })
                            : t(`badge.${b}`)}
                        </span>
                      ))}
                      {chat.lead && <span className="wa-chip wa-chip--lead">{t("list.leadTag")}</span>}
                    </span>
                  </button>
                  {chat.identityConflictAt && chat.storage === "full" && (
                    <button type="button" className="wa-row-action mp-btn mp-btn--xs mp-btn--secondary"
                      onClick={() => { setReviewError(null); setReview(chat); }}
                      aria-label={t("identity.reviewFor", { name: title })}>{t("identity.reviewShort")}</button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {cursor && chats && (
          <div className="p-3">
            <button type="button" className="mp-btn mp-btn--secondary mp-btn--block" onClick={loadMore} disabled={loadingMore} aria-busy={loadingMore}>
              {loadingMore ? t("loading") : t("list.loadMore")}
            </button>
          </div>
        )}
      </div>

      {(selected.size > 0 || bulkResult) && (
        <div className="wa-bulk" role="region" aria-label={t("bulk.label")}>
          {selected.size > 0 ? (
            <>
              <p className="wa-bulk-count" aria-live="polite">
                {t("bulk.count", { count: selected.size })}
                {outside > 0 && <span className="text-op-muted"> · {t("bulk.outside", { count: outside })}</span>}
              </p>
              <div className="wa-bulk-actions">
                <button type="button" className="mp-btn mp-btn--sm mp-btn--primary" disabled={bulkBusy} onClick={() => runBulk("sales")}>{t("bulk.sales")}</button>
                <button type="button" className="mp-btn mp-btn--sm mp-btn--primary" disabled={bulkBusy} onClick={() => runBulk("support")}>{t("bulk.support")}</button>
                <button type="button" className="mp-btn mp-btn--sm mp-btn--secondary" disabled={bulkBusy} onClick={() => runBulk("off")}>{t("bulk.off")}</button>
                <Hint text={t("bulk.excludeHint")} placement="top">
                  {describedBy => (
                    <button type="button" className="mp-btn mp-btn--sm mp-btn--danger" disabled={bulkBusy} aria-describedby={describedBy}
                      onClick={() => { setExcludeError(null); setConfirmExclude(true); }}>{t("bulk.exclude")}</button>
                  )}
                </Hint>
                <button type="button" className="mp-btn mp-btn--sm mp-btn--ghost" disabled={bulkBusy} onClick={() => { setSelected(new Set()); setAnchor(null); }}>{t("bulk.clear")}</button>
              </div>
              {bulkResult && <p className="wa-bulk-note" role="status">{bulkResult}</p>}
            </>
          ) : (
            <p className="wa-bulk-note" role="status">
              {bulkResult}
              <button type="button" className="wa-link ml-2" onClick={() => setBulkResult(null)}>{t("close")}</button>
            </p>
          )}
        </div>
      )}

      {review && (
        <ConfirmDialog
          title={t("identity.reviewTitle")}
          body={t("identity.reviewBody")}
          confirmLabel={t("identity.reviewConfirm")}
          busy={reviewBusy} error={reviewError}
          onConfirm={() => void confirmReview()}
          onClose={() => setReview(null)}
        />
      )}
      {confirmExclude && (
        <ConfirmDialog
          title={t("bulk.excludeTitle", { count: selected.size })}
          body={t("exclude.body")}
          confirmLabel={t("bulk.excludeConfirm", { count: selected.size })}
          danger busy={bulkBusy} error={excludeError}
          onConfirm={() => runBulk("exclude")}
          onClose={() => setConfirmExclude(false)}
        />
      )}
    </div>
  );
}

function shortDate(iso: string, locale: Locale) {
  const date = new Date(iso);
  const sameDay = formatDate(date, { locale, dateStyle: "short", timeStyle: undefined }) === formatDate(new Date(), { locale, dateStyle: "short", timeStyle: undefined });
  return sameDay
    ? formatDate(date, { locale, dateStyle: undefined, timeStyle: "short" })
    : formatDate(date, { locale, dateStyle: "short", timeStyle: undefined });
}
