"use client";

import { useLocale, useTranslations } from "next-intl";
import { formatDate } from "@/lib/format";
import type { Locale } from "@/i18n/config";
import type { AgentSummary } from "./client";

/** Estado del agente en este chat y su última actividad, en lenguaje del dueño. */
export function AgentPanel({ agent }: { agent: AgentSummary }) {
  const t = useTranslations("adminWhatsapp");
  const locale = useLocale() as Locale;
  const time = (iso: string) => formatDate(iso, { locale, dateStyle: "medium", timeStyle: "short" });
  const { status } = agent;
  if (status.kind === "chat_off" || status.kind === "excluded" || status.kind === "opted_out") return null;

  let text: string;
  switch (status.kind) {
    case "paused":
      text = status.until
        ? t("agentStatus.pausedUntil", { reason: t(`pause.${status.reason ?? "unknown"}`), time: time(status.until) })
        : t("agentStatus.pausedManual", { reason: t(`pause.${status.reason ?? "unknown"}`) });
      break;
    case "escalated":
      text = t("agentStatus.escalated", { reason: t(`escalation.${status.code ?? "other"}`) });
      break;
    case "waiting":
      text = status.at ? t("agentStatus.waitingAt", { time: time(status.at) }) : t("agentStatus.waiting");
      break;
    case "outside_hours":
      text = t("agentStatus.outsideHours", { time: time(status.opensAt) });
      break;
    default:
      text = t(`agentStatus.${status.kind}`);
  }
  const tone = status.kind === "ready" || status.kind === "waiting" || status.kind === "running" ? "ok"
    : status.kind === "escalated" || status.kind === "identity" || status.kind === "no_budget" ? "warn" : "muted";

  return (
    <section className={`wa-agent wa-agent--${tone}`} aria-label={t("agentStatus.label")}>
      <p className="wa-agent-status" role="status">
        <span className={`wa-dot-sm wa-dot-sm--${tone}`} aria-hidden="true" />
        {text}
      </p>
      {(agent.lastReply || agent.lastRun) && (
        <dl className="wa-agent-facts">
          {agent.lastReply && (
            <div>
              <dt>{t("agentStatus.lastReply")}</dt>
              <dd>
                <time dateTime={agent.lastReply.at}>{time(agent.lastReply.at)}</time>
                {agent.lastReply.preview && <span className="wa-agent-preview">{agent.lastReply.preview}</span>}
              </dd>
            </div>
          )}
          {agent.lastRun?.outcome && (
            <div>
              <dt>{t("agentStatus.lastTurn")}</dt>
              <dd>{t(`agentStatus.outcome.${agent.lastRun.outcome}`)} · <time dateTime={agent.lastRun.at}>{time(agent.lastRun.at)}</time></dd>
            </div>
          )}
        </dl>
      )}
    </section>
  );
}
