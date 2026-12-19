import { Prisma, type WaChat, type WaFollowUpKind, type WaRunOutcome } from "@prisma/client";
import { db } from "@/lib/db";
import { agentAvailability } from "../agent/availability";
import { followUpDue, silenceSince } from "../agent/followUpPolicy";
import { readSummary, type SummaryFields } from "../agent/summary";
import { salesDone } from "../agent/salesPolicy";
import { scheduledSalesSlot, salesCandidateSql, salesNext, salesRunning } from "../agent/salesSchedule";
import { readConnection } from "../store/connection";
import { summaryAllowedSql } from "../store/chats";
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
  followUp: { enabled: boolean; next: string | null; pending: boolean; inFlight: boolean; stopped: boolean } | null;
  /**
   * Resumen del cliente para el dueño, sólo con los resúmenes activados.
   * `fields` nulo: aún no hay resumen (chat corto o pendiente de crear).
   */
  summary: { at: string | null; fields: SummaryFields | null } | null;
  /**
   * Venta proactiva (sólo chats en venta con la función activa). `next` es
   * la primera fecha posible ya ajustada a las franjas; `closed`, la racha
   * terminó (cierre, negativa o cliente existente) hasta que el cliente escriba.
   */
  sales: { next: string | null; kind: WaFollowUpKind | null; pending: boolean; inFlight: boolean; closed: boolean } | null;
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
  const plan = support && days.length ? await followUpPlan(chat, days, now) : { pending: false, inFlight: false, next: null };
  // La misma condición «resumible» que generar y guardar (summaryAllowedSql);
  // y sólo una carga que corresponde al corte vigente.
  const [allowed] = await db.$queryRaw<{ ok: boolean }[]>`SELECT ${summaryAllowedSql("c")} AS ok FROM "WaChat" c WHERE c.id = ${chat.id}`;
  const visible = settings.summariesEnabled && settings.summaryTriggers === "ok" && !!allowed?.ok;
  const payload = visible ? readSummary(chat.summaryEnc) : null;
  const saved = payload && payload.upTo.id === chat.summaryUpToMessageId ? payload : null;
  return {
    status,
    summary: visible ? { at: saved?.at ?? null, fields: saved?.fields ?? null } : null,
    sales: chat.agentMode === "sales" && chat.storage === "full" && !chat.optedOutAt && chat.agentState !== "opted_out"
      ? await salesPlan(chat, now) : null,
    lastReply: lastReply ? { at: lastReply.sentAt.toISOString() } : null,
    lastRun: lastRun ? { at: lastRun.startedAt.toISOString(), outcome: lastRun.outcome } : null,
    followUp: support ? {
      enabled: days.length > 0,
      next: plan.next?.toISOString() ?? null,
      pending: plan.pending,
      inFlight: plan.inFlight,
      stopped: days.length > 0 && settings.followUpApi !== "ok",
    } : null,
  };
}

/**
 * Próximo seguimiento con el criterio del barrido del agente
 * (agent/followUp.ts, claimFollowUp):
 * - `pending`: hay un seguimiento esperando tu aprobación.
 * - `inFlight`: uno en camino (en cola, enviándose o con su ejecución
 *   abierta) o ya vencido a la espera del barrido: nunca una fecha pasada.
 * - `next`: la fecha que guardó el barrido (WaChat.nextFollowUpAt) o, si aún
 *   no pasó, followUpDue desde silenceSince (entrada en soporte o último
 *   mensaje, lo más reciente).
 * Nada si el agente no le escribiría: chat no disponible, sin un mensaje del
 * cliente sin revocar, otro envío pendiente, intervalos agotados o ciclo
 * cerrado por un descarte.
 */
async function followUpPlan(chat: WaChat, days: number[], now: Date) {
  const none = { pending: false, inFlight: false, next: null as Date | null };
  const [outbox, openRun] = await Promise.all([
    db.waOutbox.findMany({
      where: { chatId: chat.id, status: { in: ["proposed", "queued", "sending"] } },
      select: { status: true, agentRun: { select: { trigger: true } } },
    }),
    db.waAgentRun.findFirst({ where: { chatId: chat.id, outcome: null }, select: { trigger: true } }),
  ]);
  const followUps = outbox.filter(o => o.agentRun?.trigger === "followup");
  if (followUps.some(o => o.status === "proposed")) return { ...none, pending: true };
  if (followUps.length || openRun?.trigger === "followup") return { ...none, inFlight: true };
  if (outbox.length || openRun) return none;
  if (chat.agentState !== "idle" || chat.identityConflictAt || !chat.lastMessageAt || !chat.lastInboundAt) return none;
  if (chat.followUpCount >= days.length) return none;
  const [rejected, inbound] = await Promise.all([
    db.waOutbox.findFirst({
      where: { chatId: chat.id, cancelReason: "rejected", agentRun: { trigger: "followup", startedAt: { gte: chat.lastInboundAt } } },
      select: { id: true },
    }),
    db.waMessage.findFirst({ where: { chatId: chat.id, fromMe: false, author: "contact", revokedAt: null }, select: { id: true } }),
  ]);
  if (rejected || !inbound) return none;
  const next = chat.nextFollowUpAt ?? followUpDue(silenceSince(chat, chat.lastMessageAt), chat.followUpCount, days);
  if (!next) return none;
  return next <= now ? { ...none, inFlight: true } : { ...none, next };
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

/**
 * Próximo contacto de venta: la MISMA decisión que el barrido
 * (salesSchedule.ts: salesRunning, salesCandidateSql y salesNext). Sin fecha
 * si el barrido no programaría nada (función detenida, propuesta descartada,
 * exclusión, negativa, cliente existente…); nunca una fecha pasada.
 */
async function salesPlan(chat: WaChat, now: Date) {
  const [config, state] = await Promise.all([db.waAgentSettings.findUnique({ where: { id: "platform" } }), readConnection()]);
  const running = config && await salesRunning(db, config, state, now);
  if (!config || !running) return null;
  const none = { next: null, kind: null, pending: false, inFlight: false, closed: false };
  const [outbox, openRun] = await Promise.all([
    db.waOutbox.findMany({ where: { chatId: chat.id, status: { in: ["proposed", "queued", "sending"] } },
      select: { status: true, agentRun: { select: { trigger: true, mode: true, followUpKind: true } } } }),
    db.waAgentRun.findFirst({ where: { chatId: chat.id, outcome: null }, select: { trigger: true, mode: true } }),
  ]);
  const sales = outbox.filter(o => o.agentRun?.trigger === "followup" && o.agentRun.mode === "sales");
  const proposed = sales.find(o => o.status === "proposed");
  if (proposed) return { ...none, pending: true, kind: proposed.agentRun?.followUpKind ?? null };
  if (sales.length || openRun?.trigger === "followup") return { ...none, inFlight: true };
  const done = salesDone(config);
  if (chat.followUpCount >= done) return { ...none, closed: true };
  const [candidate] = await db.$queryRaw<{ ok: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM "WaChat" c WHERE c.id = ${chat.id} AND ${salesCandidateSql(done)}) AS ok`;
  if (!candidate?.ok) return none;
  // El barrido omite también los aplazados por tope horario o anti-bucle.
  const earliest = new Date(Math.max(+running.notBefore, +(chat.nextFollowUpAt ?? 0)));
  const next = await salesNext(db, chat, config, now, earliest);
  if (!next) return none;
  if (next.action === "close" || next.kind === "finish") return { ...none, closed: true };
  // Ya toca: lo recoge la vuelta siguiente del barrido.
  if (next.action === "contact") return { ...none, inFlight: true, kind: next.kind };
  // La fecha que guardó el barrido manda si es posterior (p. ej. una reserva fallida).
  const at = new Date(Math.max(+next.until, +earliest));
  return { ...none, next: scheduledSalesSlot(at, config)?.toISOString() ?? null, kind: next.kind };
}
