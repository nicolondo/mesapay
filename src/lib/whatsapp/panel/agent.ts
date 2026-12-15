import { Prisma, type WaChat, type WaRunOutcome } from "@prisma/client";
import { db } from "@/lib/db";
import { agentAvailability } from "../agent/availability";
import { followUpDue, silenceSince } from "../agent/followUpPolicy";
import { readConnection } from "../store/connection";
import { agentStatus, startOfDayIn, type AgentStatus } from "./agentStatus";
import { deriveConnectionState } from "./connectionState";
import { PanelError } from "./errors";
import { readSettings } from "./settings";

export type AgentSummary = {
  status: AgentStatus;
  /** Sólo la hora: el texto ya está en el hilo. */
  lastReply: { at: string } | null;
  lastRun: { at: string; outcome: WaRunOutcome | null } | null;
  /**
   * Seguimiento en soporte (sólo en chats en modo soporte). `next` es la
   * primera fecha posible según el agente (WaChat.nextFollowUpAt, de solo
   * lectura); `pending`, un seguimiento esperando tu aprobación.
   */
  followUp: { enabled: boolean; next: string | null; pending: boolean; stopped: boolean } | null;
};

/** Estado y resumen del agente en un chat. Sin tokens ni costes. */
export async function chatAgent(chatId: string, now = new Date()): Promise<AgentSummary> {
  const chat = await db.waChat.findFirst({ where: { id: chatId, kind: "individual" } });
  if (!chat) throw new PanelError("not_found");
  // readSettings crea la fila de ajustes si falta; agentAvailability la lee
  // con upsert dentro de su transacción: en serie, para no competir por crearla.
  const settings = await readSettings();
  // Instantánea del agente (no reserva cuota ni reclama turnos).
  const [availability, connection, lastRun, lastReply] = await Promise.all([
    // El chat pudo desaparecer (fusión de alias) tras la lectura: 404.
    agentAvailability(chatId).catch(error => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") throw new PanelError("not_found");
      throw error;
    }),
    readConnection(),
    db.waAgentRun.findFirst({ where: { chatId }, orderBy: [{ startedAt: "desc" }, { id: "desc" }], select: { startedAt: true, outcome: true } }),
    db.waMessage.findFirst({ where: { chatId, author: "agent" }, orderBy: [{ sentAt: "desc" }, { id: "desc" }], select: { sentAt: true } }),
  ]);
  const status = agentStatus({
    chat, now,
    agentEnabled: availability.agentEnabled,
    // El agente mira la sesión; el panel exige además un latido vigente.
    connectionOpen: availability.sessionOpen && availability.ownerReady && deriveConnectionState(connection, now) === "open",
    paused: availability.paused,
    outsideHoursUntil: availability.outsideHoursUntil,
    dailyBudget: availability.dailyBudget,
    hourly: availability.hourly,
    loop: availability.loop,
    pauseHoursAfterHuman: settings.pauseHoursAfterHuman,
  });
  const support = chat.agentMode === "support" && chat.storage === "full" && !chat.optedOutAt && chat.agentState !== "opted_out";
  const days = settings.followUpDays;
  const pending = support && days.length > 0 && !!await db.waOutbox.findFirst({
    where: { chatId, status: "proposed", agentRun: { trigger: "followup" } }, select: { id: true },
  });
  const next = support && days.length && !pending ? await nextFollowUp(chat, days) : null;
  return {
    status,
    lastReply: lastReply ? { at: lastReply.sentAt.toISOString() } : null,
    lastRun: lastRun ? { at: lastRun.startedAt.toISOString(), outcome: lastRun.outcome } : null,
    followUp: support ? {
      enabled: days.length > 0,
      next: next?.toISOString() ?? null,
      pending,
      stopped: days.length > 0 && settings.followUpApi !== "ok",
    } : null,
  };
}

/**
 * Próximo seguimiento posible, con la regla del agente: la fecha que guardó
 * el barrido (WaChat.nextFollowUpAt) o, si aún no pasó (p. ej. justo al
 * asignar soporte), followUpDue desde silenceSince, que cuenta el silencio
 * desde lo más reciente entre el último mensaje y la entrada en soporte.
 * Sin fecha si el agente no lo haría: chat no disponible, sin mensajes del
 * cliente, intervalos agotados o ciclo cerrado por un descarte.
 */
async function nextFollowUp(chat: WaChat, days: number[]): Promise<Date | null> {
  if (chat.agentState !== "idle" || chat.identityConflictAt || !chat.lastMessageAt || !chat.lastInboundAt) return null;
  if (chat.nextFollowUpAt) return chat.nextFollowUpAt;
  const rejected = await db.waOutbox.findFirst({
    where: { chatId: chat.id, cancelReason: "rejected", agentRun: { trigger: "followup", startedAt: { gte: chat.lastInboundAt } } },
    select: { id: true },
  });
  return rejected ? null : followUpDue(silenceSince(chat, chat.lastMessageAt), chat.followUpCount, days);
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
