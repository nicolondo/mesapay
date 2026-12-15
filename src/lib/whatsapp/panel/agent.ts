import type { WaRunOutcome } from "@prisma/client";
import { tryDecrypt } from "@/lib/crypto";
import { db } from "@/lib/db";
import { nextOpening } from "../agent/schedule";
import { agentStatus, startOfDayIn, type AgentStatus } from "./agentStatus";
import { previewLine } from "./chatFilters";
import { PanelError } from "./errors";
import { readSettings } from "./settings";

export type AgentSummary = {
  status: AgentStatus;
  lastReply: { at: string; preview: string | null } | null;
  lastRun: { at: string; outcome: WaRunOutcome | null } | null;
};

/** Estado y resumen del agente en un chat. Sin tokens ni costes. */
export async function chatAgent(chatId: string, now = new Date()): Promise<AgentSummary> {
  const chat = await db.waChat.findFirst({ where: { id: chatId, kind: "individual" } });
  if (!chat) throw new PanelError("not_found");
  const settings = await readSettings();
  const dayStart = startOfDayIn(settings.businessHours.timeZone, now);
  const [lastRun, lastReply] = await Promise.all([
    db.waAgentRun.findFirst({ where: { chatId }, orderBy: [{ startedAt: "desc" }, { id: "desc" }], select: { startedAt: true, outcome: true } }),
    db.waMessage.findFirst({ where: { chatId, author: "agent" }, orderBy: [{ sentAt: "desc" }, { id: "desc" }], select: { sentAt: true, textEnc: true, revokedAt: true } }),
  ]);
  const status = agentStatus({
    chat, now,
    agentEnabled: settings.agentEnabled,
    pauseHoursAfterHuman: settings.pauseHoursAfterHuman,
    dailyBudgetRuns: settings.dailyBudgetRuns,
    lastOutcomeToday: lastRun && lastRun.startedAt >= dayStart ? lastRun.outcome : null,
    nextOpening: nextOpening(now, settings.businessHours),
  });
  return {
    status,
    lastReply: lastReply ? {
      at: lastReply.sentAt.toISOString(),
      preview: lastReply.revokedAt ? null : previewLine(tryDecrypt(lastReply.textEnc), 140),
    } : null,
    lastRun: lastRun ? { at: lastRun.startedAt.toISOString(), outcome: lastRun.outcome } : null,
  };
}

export type AgentUsage = { today: { replies: number; escalations: number }; week: { replies: number; escalations: number } };

/** Uso del agente: respuestas y escalados hoy y en los últimos 7 días. */
export async function agentUsage(now = new Date()): Promise<AgentUsage> {
  const settings = await readSettings();
  const today = startOfDayIn(settings.businessHours.timeZone, now);
  const week = new Date(+today - 6 * 86_400_000);
  const count = (since: Date, outcome: WaRunOutcome) => db.waAgentRun.count({ where: { startedAt: { gte: since }, outcome } });
  const [tr, te, wr, we] = await Promise.all([count(today, "replied"), count(today, "escalated"), count(week, "replied"), count(week, "escalated")]);
  return { today: { replies: tr, escalations: te }, week: { replies: wr, escalations: we } };
}
