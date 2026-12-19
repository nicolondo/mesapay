"use client";

import { useCallback, useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { formatDate } from "@/lib/format";
import type { Locale } from "@/i18n/config";
import { api, displayPhone, errorCode, usePolling, type Proposal } from "./client";

/** Mensajes que propone el agente (seguimientos): el dueño aprueba, edita o descarta. */
export function ProposalsPanel({ onOpenChat, onCount }: { onOpenChat: (id: string) => void; onCount: (count: number) => void }) {
  const t = useTranslations("adminWhatsapp");
  const locale = useLocale() as Locale;
  const [items, setItems] = useState<Proposal[] | null>(null);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const { proposals, total } = await api<{ proposals: Proposal[]; total: number }>("proposals");
      setItems(proposals);
      setTotal(total);
      onCount(total);
      setError(null);
    } catch (e) {
      setError(t(`errors.${errorCode(e)}`));
    }
  }, [onCount, t]);

  useEffect(() => { queueMicrotask(() => void load()); }, [load]);
  usePolling(load, 15_000);

  async function resolve(item: Proposal, action: "approve" | "reject") {
    setBusy(item.id); setNotice(null); setError(null);
    const text = editing[item.id];
    try {
      await api(`proposals/${item.id}`, { method: "POST", body: action === "approve" && text !== undefined ? { action, text } : { action } });
      // Descartar un seguimiento cierra su ciclo hasta que el cliente vuelva a escribir.
      setNotice(t(action === "approve" ? "proposals.approved" : item.kind === "followup" ? "proposals.followUpRejected"
        : item.kind.startsWith("sales_") ? "proposals.sales.rejected" : "proposals.rejected"));
      setEditing(current => without(current, item.id));
      await load();
    } catch (e) {
      setError(t(`errors.${errorCode(e)}`));
      await load();
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="wa-proposals" aria-labelledby="wa-proposals-title">
      <div className="mb-4">
        <h2 id="wa-proposals-title" className="font-display text-2xl">{t("proposals.title")}</h2>
        <p className="mt-1 text-sm text-op-muted">{t("proposals.lead")}</p>
      </div>
      {notice && <p role="status" className="wa-notice-ok">{notice}</p>}
      {items && total > items.length && <p className="mb-3 text-sm text-op-muted">{t("proposals.showing", { shown: items.length, total })}</p>}
      {error && <p role="alert" className="wa-inline-error">{error}</p>}
      {items === null && !error && <p className="wa-empty" role="status">{t("loading")}</p>}
      {items?.length === 0 && (
        <div className="wa-empty">
          <p className="font-medium">{t("proposals.emptyTitle")}</p>
          <p className="mt-1 text-sm text-op-muted">{t("proposals.emptyBody")}</p>
        </div>
      )}
      <ul className="space-y-3">
        {items?.map(item => {
          const draft = editing[item.id];
          const name = item.chatName ?? displayPhone(item.phoneE164) ?? t("list.unknownContact");
          return (
            <li key={item.id} className="wa-card">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="flex flex-wrap items-baseline gap-2">
                  <button type="button" className="wa-link font-medium" onClick={() => onOpenChat(item.chatId)}>{name}</button>
                  {item.kind === "followup" && <span className="wa-chip wa-chip--followup">{t("proposals.followUpBadge")}</span>}
                  {item.kind.startsWith("sales_") && (
                    <span className="wa-chip wa-chip--sales">{t(`proposals.sales.${item.kind as "sales_opening"}`)}</span>
                  )}
                </span>
                <time className="text-xs text-op-muted" dateTime={item.createdAt}>{formatDate(item.createdAt, { locale })}</time>
              </div>
              {(item.kind === "followup" || item.kind.startsWith("sales_")) && item.silenceDays !== null && (
                <p className="mt-1 text-sm text-op-muted">{t("proposals.followUpSilence", { days: item.silenceDays })}</p>
              )}
              {draft === undefined ? (
                <p className="wa-proposal-text">{item.text ?? t("proposals.noText")}</p>
              ) : (
                <>
                  <label className="sr-only" htmlFor={`wa-edit-${item.id}`}>{t("proposals.editLabel")}</label>
                  <textarea id={`wa-edit-${item.id}`} className="wa-input mt-3 w-full" rows={4} maxLength={4096} value={draft}
                    aria-describedby={item.kind.startsWith("sales_") ? `wa-edit-help-${item.id}` : undefined}
                    onChange={e => setEditing(current => ({ ...current, [item.id]: e.target.value }))} />
                  {/* Lo editado es texto del dueño: no pasa por el validador de venta. */}
                  {item.kind.startsWith("sales_") && (
                    <p id={`wa-edit-help-${item.id}`} className="mt-1 text-xs text-op-muted">{t("proposals.sales.editHelp")}</p>
                  )}
                </>
              )}
              <div className="mt-3 flex flex-wrap gap-2">
                <button type="button" className="mp-btn mp-btn--sm mp-btn--primary" disabled={busy !== null || draft?.trim() === ""}
                  aria-busy={busy === item.id} onClick={() => resolve(item, "approve")}>
                  {draft === undefined ? t("proposals.approve") : t("proposals.approveEdited")}
                </button>
                {draft === undefined ? (
                  <button type="button" className="mp-btn mp-btn--sm mp-btn--secondary" disabled={busy !== null || item.text === null}
                    onClick={() => setEditing(current => ({ ...current, [item.id]: item.text ?? "" }))}>{t("proposals.edit")}</button>
                ) : (
                  <button type="button" className="mp-btn mp-btn--sm mp-btn--ghost" disabled={busy !== null}
                    onClick={() => setEditing(current => without(current, item.id))}>{t("cancel")}</button>
                )}
                <button type="button" className="mp-btn mp-btn--sm mp-btn--danger" disabled={busy !== null} onClick={() => resolve(item, "reject")}
                  aria-describedby={item.kind !== "reply" ? `wa-followup-reject-${item.id}` : undefined}>
                  {t("proposals.reject")}
                </button>
              </div>
              {item.kind !== "reply" && (
                <p id={`wa-followup-reject-${item.id}`} className="mt-2 text-xs text-op-muted">
                  {t(item.kind === "followup" ? "proposals.followUpRejectHelp" : "proposals.sales.rejectHelp")}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function without(drafts: Record<string, string>, id: string) {
  const next = { ...drafts };
  delete next[id];
  return next;
}
