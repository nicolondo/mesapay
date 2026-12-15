"use client";

import type { ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { formatDate } from "@/lib/format";
import type { Locale } from "@/i18n/config";
import type { AgentSummary } from "./client";

/** Estado del agente en este chat y su última actividad, en lenguaje del dueño. */
/**
 * Va en la misma fila que el selector de modo para dejar al hilo su altura.
 * Si no hay nada que decir (agente apagado en el chat…), muestra `fallback`.
 */
export function AgentPanel({ agent, fallback = null }: { agent: AgentSummary; fallback?: ReactNode }) {
  const t = useTranslations("adminWhatsapp");
  const locale = useLocale() as Locale;
  // Hoy basta la hora; otro día lleva también la fecha.
  const time = (iso: string) => {
    const day = (d: string | Date) => formatDate(d, { locale, dateStyle: "short", timeStyle: undefined });
    const sameDay = day(iso) === day(new Date());
    return formatDate(iso, { locale, dateStyle: sameDay ? undefined : "medium", timeStyle: "short" });
  };
  const { status } = agent;
  if (status.kind === "chat_off" || status.kind === "excluded" || status.kind === "opted_out") return fallback;

  // La pausa y el escalado ya tienen su aviso con «Reanudar»; aquí sólo se
  // añade cuándo vuelve solo el agente, si es que vuelve.
  let text: string | null;
  switch (status.kind) {
    case "paused":
      text = status.until ? t("agentStatus.resumesAt", { time: time(status.until) }) : null;
      break;
    case "escalated":
      text = null;
      break;
    case "waiting":
      text = status.at ? t("agentStatus.waitingAt", { time: time(status.at) }) : t("agentStatus.waiting");
      break;
    case "outside_hours":
      text = t("agentStatus.outsideHours", { time: time(status.opensAt) });
      break;
    case "loop_limit":
      text = status.until ? t("agentStatus.loopLimitUntil", { time: time(status.until) }) : t("agentStatus.loopLimit");
      break;
    case "hourly_limit":
      text = status.until ? t("agentStatus.hourlyLimitUntil", { time: time(status.until) }) : t("agentStatus.hourlyLimit");
      break;
    default:
      text = t(`agentStatus.${status.kind}`);
  }
  const tone = status.kind === "ready" || status.kind === "waiting" || status.kind === "running" ? "ok"
    : status.kind === "escalated" || status.kind === "identity" || status.kind === "no_budget" || status.kind === "hourly_limit" || status.kind === "loop_limit"
      || status.kind === "not_connected" || status.kind === "no_phone" ? "warn" : "muted";

  // Una sola línea; la actividad (sin repetir el texto, que ya está en el hilo) va plegada.
  const activity = agent.lastReply || agent.lastRun?.outcome;
  if (!text && !activity) return fallback;
  return (
    <section className={`wa-agent wa-agent--${tone}`} aria-label={t("agentStatus.label")}>
      {text
        ? <p className="wa-agent-status" role="status"><span className={`wa-dot-sm wa-dot-sm--${tone}`} aria-hidden="true" />{text}</p>
        : <span />}
      {activity && (
        <details className="wa-agent-more">
          <summary>{t("agentStatus.activity")}</summary>
          <dl className="wa-agent-facts">
            {agent.lastReply && (
              <div>
                <dt>{t("agentStatus.lastReply")}</dt>
                <dd><time dateTime={agent.lastReply.at}>{time(agent.lastReply.at)}</time></dd>
              </div>
            )}
            {agent.lastRun?.outcome && (
              <div>
                <dt>{t("agentStatus.lastTurn")}</dt>
                <dd>{t(`agentStatus.outcome.${agent.lastRun.outcome}`)} · <time dateTime={agent.lastRun.at}>{time(agent.lastRun.at)}</time></dd>
              </div>
            )}
          </dl>
        </details>
      )}
    </section>
  );
}
