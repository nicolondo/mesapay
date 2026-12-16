"use client";

import { Fragment, memo, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { formatDate } from "@/lib/format";
import type { Locale } from "@/i18n/config";
import { messageLabelKind } from "@/lib/whatsapp/panel/chatFilters";
import { ApiError, api, displayPhone, errorCode, newKey, usePolling, type AgentSummary, type ChatSummary, type PendingSend, type ThreadMessage, type ThreadPage } from "./client";
import { AgentPanel } from "./AgentPanel";
import { attemptFor, type Attempt } from "./clientState";
import { ConfirmDialog } from "./ConfirmDialog";
import { Hint } from "./Hint";
import { MessageMedia } from "./MessageMedia";

type Detail = { chat: ChatSummary; thread: ThreadPage; agent: AgentSummary };
type Confirm = "exclude" | "allow_contact" | "clear_identity" | { retry: PendingSend } | null;
const MODES = ["off", "sales", "support"] as const;

export function ChatThread({ chatId, onBack, onChanged }: {
  chatId: string;
  onBack: () => void;
  onChanged: () => void;
}) {
  const t = useTranslations("adminWhatsapp");
  const locale = useLocale() as Locale;
  const [chat, setChat] = useState<ChatSummary | null>(null);
  const [latest, setLatest] = useState<ThreadPage | null>(null);
  const [agent, setAgent] = useState<AgentSummary | null>(null);
  const [older, setOlder] = useState<ThreadMessage[]>([]);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  // Clave del último intento: sólo vale para ese mismo texto. Se reutiliza si
  // se reintenta tras un corte de red (el servidor lo cuenta una vez); si el
  // texto cambia, o tras éxito o key_conflict, la siguiente es nueva.
  const attempt = useRef<Attempt | null>(null);
  // Una clave estable por envío a reintentar, no una nueva en cada clic.
  const retryKeys = useRef(new Map<string, string>());
  const [gone, setGone] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

  const load = useCallback(async () => {
    try {
      const detail = await api<Detail>(`chats/${chatId}`);
      setChat(detail.chat);
      setLatest(detail.thread);
      setAgent(detail.agent);
      setLoadError(null);
    } catch (e) {
      // El chat dejó de existir (p. ej. se unió con otro al resolver su identidad).
      if (e instanceof ApiError && e.code === "not_found") { setGone(true); onChanged(); return; }
      setLoadError(t(`errors.${errorCode(e)}`));
    }
  }, [chatId, t, onChanged]);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      setChat(null); setLatest(null); setOlder([]); setHasOlder(false); setLoadError(null);
      setActionError(null); setDraft(""); setSendError(null); attempt.current = null; retryKeys.current.clear();
      setGone(false); stickToBottom.current = true;
      void load();
    });
    return () => { active = false; };
  }, [load]);
  usePolling(load, gone ? null : 5_000);
  // Referencia estable para las burbujas memorizadas aunque cambie el padre.
  const reload = useRef(load);
  useEffect(() => { reload.current = load; }, [load]);
  const mediaChanged = useCallback(() => { void reload.current(); }, []);

  // Sin páginas viejas cargadas, lo dice la página más reciente.
  const canLoadOlder = older.length ? hasOlder : latest?.hasMore ?? false;

  const messages = (() => {
    const fresh = latest?.messages ?? [];
    const ids = new Set(fresh.map(m => m.id));
    return [...older.filter(m => !ids.has(m.id)), ...fresh];
  })();

  useEffect(() => {
    const el = scroller.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [messages.length, latest?.pending.length]);

  async function loadOlder() {
    const first = messages[0];
    if (!first) return;
    setLoadingOlder(true);
    stickToBottom.current = false;
    const el = scroller.current;
    const previousHeight = el?.scrollHeight ?? 0;
    try {
      const page = await api<ThreadPage>(`chats/${chatId}/messages?before=${encodeURIComponent(first.id)}`);
      setOlder(current => [...page.messages, ...current]);
      setHasOlder(page.hasMore);
      // Mantener a la vista lo que se estaba leyendo.
      requestAnimationFrame(() => { if (el) el.scrollTop = el.scrollHeight - previousHeight; });
    } catch (e) {
      setActionError(t(`errors.${errorCode(e)}`));
    } finally {
      setLoadingOlder(false);
    }
  }

  async function patch(body: Record<string, unknown>) {
    if (!chat) return;
    setBusy(true); setActionError(null);
    try {
      const result = await api<{ chat: ChatSummary }>(`chats/${chatId}`, { method: "PATCH", body });
      setChat(result.chat);
      setConfirm(null);
      onChanged();
      await load();
    } catch (e) {
      const code = errorCode(e);
      setActionError(t(`errors.${code}`));
      if (code === "version_conflict") await load();
    } finally {
      setBusy(false);
    }
  }

  async function send() {
    const text = draft.trim();
    if (!text || sending) return;
    const current = attemptFor(attempt.current, text, newKey);
    attempt.current = current;
    setSending(true); setSendError(null);
    try {
      await api(`chats/${chatId}/messages`, { method: "POST", body: { idempotencyKey: current.key, text } });
      setDraft(""); attempt.current = null; stickToBottom.current = true;
      await load();
      onChanged();
    } catch (e) {
      const code = errorCode(e);
      // La clave ya quedó usada por otro texto: el siguiente intento lleva otra.
      if (code === "key_conflict") attempt.current = null;
      setSendError(t(`errors.${code}`));
    } finally {
      setSending(false);
    }
  }

  async function retry(item: PendingSend) {
    const key = retryKeys.current.get(item.id) ?? newKey();
    retryKeys.current.set(item.id, key);
    setBusy(true); setActionError(null);
    try {
      await api(`chats/${chatId}/messages`, { method: "POST", body: { idempotencyKey: key, retryOf: item.id } });
      retryKeys.current.delete(item.id);
      setConfirm(null);
      await load();
    } catch (e) {
      const code = errorCode(e);
      if (code === "key_conflict" || code === "not_retryable") retryKeys.current.delete(item.id);
      setActionError(t(`errors.${code}`));
    } finally {
      setBusy(false);
    }
  }

  if (gone) {
    return (
      <div className="wa-thread">
        <ThreadBack onBack={onBack} />
        <div className="wa-empty" role="alert">
          <p className="font-medium">{t("thread.goneTitle")}</p>
          <p className="mt-1 text-sm">{t("thread.goneBody")}</p>
          <button type="button" className="mp-btn mp-btn--secondary mt-3" onClick={onBack}>{t("thread.back")}</button>
        </div>
      </div>
    );
  }
  if (loadError && !chat) {
    return (
      <div className="wa-thread">
        <ThreadBack onBack={onBack} />
        <div className="wa-empty"><p role="alert">{loadError}</p>
          <button type="button" className="mp-btn mp-btn--secondary mt-3" onClick={() => void load()}>{t("retry")}</button>
        </div>
      </div>
    );
  }
  if (!chat || !latest) {
    return <div className="wa-thread"><ThreadBack onBack={onBack} /><p className="wa-empty" role="status">{t("loading")}</p></div>;
  }

  const title = chat.name ?? displayPhone(chat.phoneE164) ?? t("list.unknownContact");
  const excluded = chat.storage === "excluded";
  const optedOut = chat.badges.includes("opted_out");

  return (
    <div className="wa-thread">
      <header className="wa-thread-head">
        <ThreadBack onBack={onBack} />
        <div className="min-w-0 flex-1">
          <h2 className="wa-thread-title">{title}</h2>
          <p className="wa-thread-sub">
            {chat.name && chat.phoneE164 && <span className="tabular-nums">{displayPhone(chat.phoneE164)}</span>}
            {chat.lead
              ? <Link href={`/comercial/crm/${chat.lead.id}`} prefetch={false} className="wa-link">{t("thread.lead", { name: chat.lead.name })}</Link>
              : <span>{t("thread.noLead")}</span>}
          </p>
        </div>
        {!excluded && (
          <Hint text={t("thread.excludeHint")}>
            {describedBy => (
              <button type="button" className="mp-btn mp-btn--sm mp-btn--ghost" aria-describedby={describedBy}
                onClick={() => { setActionError(null); setConfirm("exclude"); }} disabled={busy}>
                {t("thread.exclude")}
              </button>
            )}
          </Hint>
        )}
      </header>

      {!excluded && (
        <div className="wa-thread-controls">
          <fieldset className="wa-segmented" disabled={busy || optedOut}>
            <legend className="sr-only">{t("thread.modeLabel")}</legend>
            {MODES.map(mode => (
              <label key={mode} className={[chat.mode === mode && "is-active", mode !== "off" && !chat.phoneE164 && "is-disabled"].filter(Boolean).join(" ") || undefined}>
                <input type="radio" name={`wa-mode-${chat.id}`} value={mode} checked={chat.mode === mode}
                  disabled={mode !== "off" && !chat.phoneE164}
                  onChange={() => void patch({ action: "mode", version: chat.version, mode })} />
                <span>{t(`modeShort.${mode}`)}</span>
              </label>
            ))}
          </fieldset>
          {/* El estado del agente ocupa la misma fila; sin agente en el chat, la ayuda del modo. */}
          {agent
            ? <AgentPanel agent={agent} fallback={<p className="text-xs text-op-muted">{t("thread.modeHelp")}</p>} />
            : <p className="text-xs text-op-muted">{t("thread.modeHelp")}</p>}
          {agent?.followUp && <FollowUpLine followUp={agent.followUp} />}
          {agent?.sales && <SalesLine sales={agent.sales} />}
          {agent?.summary && <SummaryBox summary={agent.summary} />}
          {!chat.phoneE164 && <p className="wa-no-phone" role="note">{t("thread.noPhone")}</p>}
        </div>
      )}

      {chat.identityConflictAt && !excluded && (
        <div className="wa-banner wa-banner--warn" role="status">
          <p>{t("banner.identity")}</p>
          <button type="button" className="mp-btn mp-btn--sm mp-btn--secondary" disabled={busy}
            onClick={() => { setActionError(null); setConfirm("clear_identity"); }}>{t("identity.review")}</button>
        </div>
      )}
      <StateBanner chat={chat} busy={busy}
        onResume={() => void patch({ action: "resume", version: chat.version })}
        onAllowContact={() => { setActionError(null); setConfirm("allow_contact"); }}
        onInclude={() => void patch({ action: "include" })} />
      {actionError && <p role="alert" className="wa-inline-error">{actionError}</p>}

      <div className="wa-messages" ref={scroller} tabIndex={0} aria-label={t("thread.messagesLabel")}
        onScroll={e => { const el = e.currentTarget; stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}>
        {canLoadOlder && !excluded && (
          <div className="wa-load-older">
            <button type="button" className="mp-btn mp-btn--xs mp-btn--ghost" onClick={loadOlder} disabled={loadingOlder} aria-busy={loadingOlder}>
              {loadingOlder ? t("loading") : t("thread.loadOlder")}
            </button>
          </div>
        )}
        {messages.length === 0 && latest.pending.length === 0 && (
          <p className="wa-empty">{excluded ? t("thread.excludedEmpty") : t("thread.empty")}</p>
        )}
        <ol className="wa-bubbles">
          {messages.map((message, i) => {
            const previous = messages[i - 1];
            const day = dayKey(message.sentAt, locale);
            return (
              <Fragment key={message.id}>
                {(!previous || dayKey(previous.sentAt, locale) !== day) && <li className="wa-divider"><span>{day}</span></li>}
                {message.source === "history" && previous?.source !== "history" && <li className="wa-divider wa-divider--history"><span>{t("thread.history")}</span></li>}
                {message.source === "live" && previous?.source === "history" && <li className="wa-divider wa-divider--history"><span>{t("thread.liveFromHere")}</span></li>}
                <Bubble chatId={chatId} message={message} onMediaChanged={mediaChanged} />
              </Fragment>
            );
          })}
          {latest.pending.map(item => (
            <li key={item.id} className={`wa-bubble wa-bubble--out wa-bubble--${item.author} wa-bubble--pending wa-bubble--${item.status}`}>
              <span className="wa-bubble-author">{t(`author.${item.author}`)}</span>
              {item.text && <p className="wa-bubble-text">{item.text}</p>}
              <span className="wa-bubble-meta">
                <span className={`wa-send wa-send--${item.status}`}>{t(`send.${item.status}`)}</span>
                {(item.status === "failed" || item.status === "uncertain") && (
                  <button type="button" className="wa-link" disabled={busy}
                    onClick={() => item.status === "uncertain" ? setConfirm({ retry: item }) : void retry(item)}>
                    {t(item.status === "uncertain" ? "send.resend" : "send.retry")}
                  </button>
                )}
              </span>
              {item.errorCode && (item.status === "failed" || item.status === "uncertain") && (
                <span className="wa-bubble-help">{t(`outboxError.${item.errorCode}`)}</span>
              )}
              {item.status === "uncertain" && <span className="wa-bubble-help">{t("send.uncertainHelp")}</span>}
            </li>
          ))}
        </ol>
      </div>

      {!excluded && (
        <form className="wa-composer" onSubmit={e => { e.preventDefault(); void send(); }}>
          <label htmlFor={`wa-draft-${chat.id}`} className="sr-only">{t("composer.label")}</label>
          <textarea id={`wa-draft-${chat.id}`} className="wa-input wa-composer-input" rows={2} maxLength={4096}
            placeholder={t("composer.placeholder")} value={draft}
            onChange={e => { setDraft(e.target.value); setSendError(null); }}
            onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} />
          <button type="submit" className="mp-btn mp-btn--primary" disabled={sending || !draft.trim()} aria-busy={sending}>
            {sending ? t("composer.sending") : t("composer.send")}
          </button>
          <p className="wa-composer-help">{sendError ? <span role="alert" className="text-red-700">{sendError}</span> : t("composer.help")}</p>
        </form>
      )}

      {confirm === "exclude" && (
        <ConfirmDialog title={t("exclude.title")} body={t("exclude.body")} confirmLabel={t("exclude.confirm")} danger busy={busy} error={actionError}
          onConfirm={() => void patch({ action: "exclude", confirm: true })} onClose={() => setConfirm(null)} />
      )}
      {confirm === "clear_identity" && (
        <ConfirmDialog title={t("identity.reviewTitle")} body={t("identity.reviewBody")} confirmLabel={t("identity.reviewConfirm")} busy={busy} error={actionError}
          onConfirm={() => void patch({ action: "clear_identity", version: chat.version, confirm: true })} onClose={() => setConfirm(null)} />
      )}
      {confirm === "allow_contact" && (
        <ConfirmDialog title={t("allowContact.title")} body={t("allowContact.body")} confirmLabel={t("allowContact.confirm")} busy={busy} error={actionError}
          onConfirm={() => void patch({ action: "allow_contact", version: chat.version, confirm: true })} onClose={() => setConfirm(null)} />
      )}
      {confirm && typeof confirm === "object" && (
        <ConfirmDialog title={t("send.resendTitle")} body={t("send.resendBody")} confirmLabel={t("send.resend")} busy={busy} error={actionError}
          onConfirm={() => void retry(confirm.retry)} onClose={() => setConfirm(null)} />
      )}
    </div>
  );

}

/**
 * Burbuja de un mensaje. A nivel de módulo y memorizada: el sondeo cada 5 s
 * y cada tecla del compositor vuelven a pintar el hilo, pero un mensaje sin
 * cambios conserva su nodo (el audio sigue sonando, el visor de imagen sigue
 * abierto y nada se vuelve a pedir ni a descifrar).
 */
export const Bubble = memo(function Bubble({ chatId, message, onMediaChanged }: {
  chatId: string;
  message: ThreadMessage;
  onMediaChanged: () => void;
}) {
  const t = useTranslations("adminWhatsapp");
  const locale = useLocale() as Locale;
  const inbound = message.author === "contact";
  const system = message.author === "system";
  const label = messageLabelKind(message.kind, message.text);
  return (
    <li className={`wa-bubble ${system ? "wa-bubble--system" : inbound ? "wa-bubble--in" : `wa-bubble--out wa-bubble--${message.author}`}`}>
      {!inbound && !system && <span className="wa-bubble-author">{t(`author.${message.author}`)}</span>}
      {label && !message.revoked && !message.media && <span className="wa-bubble-kind">{t(`kind.${label}`)}</span>}
      {message.media && (message.kind === "audio" || message.kind === "image") &&
        <MessageMedia chatId={chatId} messageId={message.id} kind={message.kind} media={message.media} onChanged={onMediaChanged} />}
      {message.revoked
        ? <p className="wa-bubble-text wa-bubble-revoked">{t("thread.revoked")}</p>
        : message.text && <p className="wa-bubble-text">{message.text}</p>}
      <span className="wa-bubble-meta">
        <time dateTime={message.sentAt}>{formatDate(message.sentAt, { locale, dateStyle: undefined, timeStyle: "short" })}</time>
        {!inbound && !system && message.status !== "sent" && <span>{t(`delivery.${message.status}`)}</span>}
      </span>
    </li>
  );
}, (before, after) => before.chatId === after.chatId && before.onMediaChanged === after.onMediaChanged &&
  sameMessage(before.message, after.message));

/** Cada sondeo trae objetos nuevos: comparar el contenido, no la referencia. */
export function sameMessage(a: ThreadMessage, b: ThreadMessage) {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function ThreadBack({ onBack }: { onBack: () => void }) {
  const t = useTranslations("adminWhatsapp");
  return (
    <button type="button" className="wa-back mp-btn mp-btn--sm mp-btn--ghost" onClick={onBack} aria-label={t("thread.back")}>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6" /></svg>
    </button>
  );
}

function StateBanner({ chat, busy, onResume, onAllowContact, onInclude }: {
  chat: ChatSummary; busy: boolean; onResume: () => void; onAllowContact: () => void; onInclude: () => void;
}) {
  const t = useTranslations("adminWhatsapp");
  if (chat.storage === "excluded") {
    return (
      <div className="wa-banner">
        <p>{t("banner.excluded")}</p>
        <button type="button" className="mp-btn mp-btn--sm mp-btn--secondary" onClick={onInclude} disabled={busy}>{t("banner.include")}</button>
      </div>
    );
  }
  if (chat.badges.includes("opted_out")) {
    return (
      <div className="wa-banner wa-banner--warn">
        <p>{t("banner.optedOut")}</p>
        <button type="button" className="mp-btn mp-btn--sm mp-btn--secondary" onClick={onAllowContact} disabled={busy}>{t("allowContact.action")}</button>
      </div>
    );
  }
  if (chat.badges.includes("paused") || chat.badges.includes("escalated")) {
    const escalated = chat.badges.includes("escalated");
    return (
      <div className={`wa-banner ${escalated ? "wa-banner--warn" : ""}`}>
        <div className="min-w-0">
          <p>{escalated
            ? t("banner.escalated", { reason: t(`escalation.${chat.escalationCode ?? "other"}`) })
            : t("banner.paused", { reason: t(`pause.${chat.pauseCode ?? "unknown"}`) })}</p>
          {escalated && chat.escalationNote && <p className="mt-1 text-sm text-op-muted">{chat.escalationNote}</p>}
        </div>
        <button type="button" className="mp-btn mp-btn--sm mp-btn--secondary" onClick={onResume} disabled={busy}>{t("banner.resume")}</button>
      </div>
    );
  }
  return null;
}

function dayKey(iso: string, locale: Locale) {
  return formatDate(iso, { locale, dateStyle: "medium", timeStyle: undefined });
}

/** Seguimiento en soporte: una línea discreta con la próxima fecha posible. */
function FollowUpLine({ followUp }: { followUp: NonNullable<AgentSummary["followUp"]> }) {
  const t = useTranslations("adminWhatsapp");
  const locale = useLocale() as Locale;
  const text = !followUp.enabled ? t("thread.followUpOff")
    : followUp.stopped ? t("thread.followUpStopped")
    : followUp.pending ? t("thread.followUpPending")
    : followUp.inFlight ? t("thread.followUpInFlight")
    : followUp.next ? t("thread.followUpNext", { date: formatDate(followUp.next, { locale, dateStyle: undefined, timeStyle: undefined, day: "numeric", month: "short" }) })
    : t("thread.followUpNone");
  return <p className="wa-followup-line">{text}</p>;
}

// Mismo orden que SUMMARY_FIELDS del agente (ese módulo usa la base de datos).
const SUMMARY_ORDER = ["quien", "negocio", "necesidad", "objeciones", "pendienteNuestro", "pendienteCliente", "estado", "ultimoTema"] as const;

/** Resumen del cliente, plegado para dejar al hilo su altura. */
function SummaryBox({ summary }: { summary: NonNullable<AgentSummary["summary"]> }) {
  const t = useTranslations("adminWhatsapp");
  const locale = useLocale() as Locale;
  const { fields } = summary;
  return (
    <details className="wa-summary">
      <summary>{t("summary.title")}</summary>
      {fields ? (
        <>
          <dl className="wa-summary-fields">
            {SUMMARY_ORDER.filter(key => fields[key] && fields[key] !== "—").map(key => (
              <div key={key}>
                <dt>{t(`summary.fields.${key}`)}</dt>
                <dd>{fields[key]}</dd>
              </div>
            ))}
          </dl>
          <p className="wa-summary-note">
            {summary.at && <>{t("summary.updated", { time: formatDate(summary.at, { locale, dateStyle: "medium", timeStyle: "short" }) })} · </>}
            {t("summary.note")}
          </p>
        </>
      ) : <p className="wa-summary-note">{t("summary.empty")}</p>}
    </details>
  );
}

/** Próximo contacto de venta proactiva en este chat (sólo con la función activa). */
function SalesLine({ sales }: { sales: NonNullable<AgentSummary["sales"]> }) {
  const t = useTranslations("adminWhatsapp");
  const locale = useLocale() as Locale;
  const kind = sales.kind && sales.kind.startsWith("sales_") ? t(`proposals.sales.${sales.kind as "sales_opening"}`) : null;
  const text = sales.pending ? t("thread.salesPending", { kind: kind ?? "" })
    : sales.inFlight ? t("thread.salesInFlight")
    : sales.closed ? t("thread.salesClosed")
    : sales.next ? t("thread.salesNext", { kind: kind ?? "", date: formatDate(sales.next, { locale, dateStyle: "medium", timeStyle: "short" }) })
    : t("thread.salesNone");
  return <p className="wa-followup-line">{text}</p>;
}
