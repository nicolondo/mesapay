"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { formatDate } from "@/lib/format";
import type { Locale } from "@/i18n/config";
import { connectionPollMs } from "@/lib/whatsapp/panel/connectionState";
import { api, displayPhone, errorCode, usePolling, type ConnectionView } from "./client";
import { ConfirmDialog } from "./ConfirmDialog";

const LINKABLE = new Set(["disconnected", "logged_out", "error"]);
const UNLINKABLE = new Set(["open", "pairing", "connecting", "service_down", "error"]);
const TONE: Record<string, string> = {
  open: "wa-state--ok", pairing: "wa-state--info", connecting: "wa-state--info",
  disconnected: "wa-state--muted", logged_out: "wa-state--muted", error: "wa-state--bad", service_down: "wa-state--bad",
};

export function ConnectionPanel({ connection, onChange }: {
  connection: ConnectionView | null;
  onChange: (next: ConnectionView) => void;
}) {
  const t = useTranslations("adminWhatsapp");
  const locale = useLocale() as Locale;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  usePolling(async () => {
    onChange(await api<ConnectionView>("connection"));
    setNow(Date.now());
  }, connection ? connectionPollMs(connection.state) : 5_000);

  async function act(action: "link" | "unlink") {
    setBusy(true); setError(null);
    try {
      onChange(await api<ConnectionView>("connection", { method: "POST", body: action === "unlink" ? { action, confirm: true } : { action } }));
      setConfirmUnlink(false);
    } catch (e) {
      setError(t(`errors.${errorCode(e)}`));
    } finally {
      setBusy(false);
    }
  }

  if (!connection) return <p className="wa-empty" role="status">{t("loading")}</p>;
  const { state } = connection;
  const secondsLeft = connection.qrExpiresAt ? Math.max(0, Math.round((Date.parse(connection.qrExpiresAt) - now) / 1000)) : null;

  return (
    <div className="wa-connection">
      <section className="wa-card" aria-labelledby="wa-connection-title">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="mp-eyebrow">{t("connection.eyebrow")}</p>
            <h2 id="wa-connection-title" className="mt-1 font-display text-2xl">{t("connection.title")}</h2>
          </div>
          <span className={`wa-state ${TONE[state]}`} role="status">{t(`connection.state.${state}`)}</span>
        </div>
        <p className="mt-3 text-sm leading-relaxed text-op-muted">{t(`connection.describe.${state}`)}</p>

        {state === "open" && (
          <dl className="wa-facts">
            {connection.displayName && <div><dt>{t("connection.name")}</dt><dd>{connection.displayName}</dd></div>}
            {connection.phoneE164 && <div><dt>{t("connection.number")}</dt><dd className="tabular-nums">{displayPhone(connection.phoneE164)}</dd></div>}
            {connection.connectedAt && <div><dt>{t("connection.since")}</dt><dd>{formatDate(connection.connectedAt, { locale })}</dd></div>}
          </dl>
        )}
        {state === "error" && connection.errorCode && (
          <p className="mt-3 text-sm">{t("connection.errorCode")} <code className="font-mono text-xs">{connection.errorCode}</code></p>
        )}
        {state === "service_down" && connection.lastHeartbeatAt && (
          <p className="mt-3 text-sm text-op-muted">{t("connection.lastSignal", { date: formatDate(connection.lastHeartbeatAt, { locale }) })}</p>
        )}

        {state === "pairing" && connection.qrSvg && (
          <div className="wa-qr">
            {/* El SVG se genera en el servidor; como imagen no ejecuta nada. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(connection.qrSvg)}`} alt={t("connection.qrAlt")} width={232} height={232} className="wa-qr-image" />
            <div className="min-w-0">
              <h3 className="font-medium">{t("connection.scanTitle")}</h3>
              <ol className="wa-steps">
                <li>{t("connection.step1")}</li>
                <li>{t("connection.step2")}</li>
                <li>{t("connection.step3")}</li>
                <li>{t("connection.step4")}</li>
              </ol>
              {secondsLeft !== null && (
                <p className="mt-3 text-xs text-op-muted" aria-live="polite">
                  {secondsLeft > 0 ? t("connection.expiresIn", { seconds: secondsLeft }) : t("connection.qrRefreshing")}
                </p>
              )}
            </div>
          </div>
        )}
        {state === "pairing" && !connection.qrSvg && <p className="mt-4 text-sm text-op-muted">{t("connection.qrRefreshing")}</p>}

        {error && <p role="alert" className="mt-4 text-sm text-red-700">{error}</p>}
        <div className="mt-5 flex flex-wrap gap-2">
          {LINKABLE.has(state) && (
            <button type="button" className="mp-btn mp-btn--primary" onClick={() => act("link")} disabled={busy} aria-busy={busy}>
              {busy ? t("working") : t("connection.link")}
            </button>
          )}
          {UNLINKABLE.has(state) && (
            <button type="button" className="mp-btn mp-btn--danger" onClick={() => { setError(null); setConfirmUnlink(true); }} disabled={busy}>
              {t("connection.unlink")}
            </button>
          )}
        </div>
      </section>

      <aside className="wa-notice" aria-labelledby="wa-risk-title">
        <h3 id="wa-risk-title" className="font-medium">{t("connection.riskTitle")}</h3>
        <p className="mt-1 text-sm leading-relaxed">{t("connection.riskBody")}</p>
      </aside>

      {confirmUnlink && (
        <ConfirmDialog
          title={t("connection.unlinkTitle")}
          body={t("connection.unlinkBody")}
          confirmLabel={t("connection.unlinkConfirm")}
          danger busy={busy} error={error}
          onConfirm={() => act("unlink")}
          onClose={() => setConfirmUnlink(false)}
        />
      )}
    </div>
  );
}
