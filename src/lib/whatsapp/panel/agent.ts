import { createHash } from "node:crypto";
import type { WaRunOutcome } from "@prisma/client";
import { db } from "@/lib/db";
import { nextOpening } from "../agent/schedule";
import { readConnection } from "../store/connection";
import { agentStatus, startOfDayIn, type AgentStatus } from "./agentStatus";
import { deriveConnectionState } from "./connectionState";
import { PanelError } from "./errors";
import { readSettings } from "./settings";

const HOUR = 3_600_000;

export type AgentSummary = {
  status: AgentStatus;
  /** Sólo la hora: el texto ya está en el hilo. */
  lastReply: { at: string } | null;
  lastRun: { at: string; outcome: WaRunOutcome | null } | null;
};

/**
 * Contador diario que consume el agente (agent/run.ts: rateLimit
 * "wa:daily:<dueño>" con el día que empieza a las 05:00 UTC). Se lee sin
 * consumir nada.
 */
async function dailyHits(ownerUserId: string, now: Date) {
  const bucket = Math.floor((+now - 5 * HOUR) / 86_400_000);
  const key = createHash("sha256").update(`wa:daily:${ownerUserId}:${bucket}`).digest("hex");
  return (await db.rateLimitBucket.findUnique({ where: { key }, select: { hits: true } }))?.hits ?? 0;
}

/** Estado y resumen del agente en un chat. Sin tokens ni costes. */
export async function chatAgent(chatId: string, now = new Date()): Promise<AgentSummary> {
  const chat = await db.waChat.findFirst({ where: { id: chatId, kind: "individual" } });
  if (!chat) throw new PanelError("not_found");
  const [settings, connection] = await Promise.all([readSettings(), readConnection()]);
  const [lastRun, lastReply, recent, hits] = await Promise.all([
    db.waAgentRun.findFirst({ where: { chatId }, orderBy: [{ startedAt: "desc" }, { id: "desc" }], select: { startedAt: true, outcome: true } }),
    db.waMessage.findFirst({ where: { chatId, author: "agent" }, orderBy: [{ sentAt: "desc" }, { id: "desc" }], select: { sentAt: true } }),
    db.waAgentRun.findMany({ where: { chatId, startedAt: { gt: new Date(+now - HOUR) } }, select: { startedAt: true } }),
    connection.ownerUserId ? dailyHits(connection.ownerUserId, now) : Promise.resolve(0),
  ]);
  const status = agentStatus({
    chat, now,
    agentEnabled: settings.agentEnabled,
    connectionOpen: !!connection.ownerUserId && deriveConnectionState(connection, now) === "open",
    pauseHoursAfterHuman: settings.pauseHoursAfterHuman,
    dailyBudgetRuns: settings.dailyBudgetRuns,
    dailyExhausted: hits >= settings.dailyBudgetRuns,
    maxRunsPerHour: settings.maxRunsPerHour,
    runsLastHour: recent.map(r => r.startedAt),
    nextOpening: nextOpening(now, settings.businessHours),
  });
  return {
    status,
    lastReply: lastReply ? { at: lastReply.sentAt.toISOString() } : null,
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
