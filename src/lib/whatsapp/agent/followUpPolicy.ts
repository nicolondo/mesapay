import type { Prisma, WaChat } from "@prisma/client";
import { createHash } from "node:crypto";
import { dailyResetAt } from "./availability";

const day = 86_400_000;
const dailyLimit = 20;

export function validFollowUpDays(days: number[]) {
  return days.length <= 3 && days.every(n => Number.isInteger(n) && n >= 1 && n <= 365);
}

// Cada posición es un intervalo desde el último mensaje, no un día
// acumulado desde el primer contacto. Una configuración inválida se apaga.
export function followUpDue(at: Date, count: number, days: number[]) {
  return validFollowUpDays(days) && days[count] ? new Date(+at + days[count] * day) : null;
}

export function readyForFollowUp(chat: WaChat, days: number[], now: Date) {
  const due = chat.lastMessageAt && followUpDue(chat.lastMessageAt, chat.followUpCount, days);
  return !!(due && due <= now && chat.lastInboundAt && chat.agentMode === "support" && chat.agentState === "idle" &&
    chat.kind === "individual" && chat.storage === "full" && !chat.identityConflictAt && !chat.optedOutAt);
}

// La aprobación puede agrupar propuestas de días distintos. Limitar por
// separado el gasto al crear y los contactos reales al escribir al socket.
// El id aleatorio de la última reserva fija la variación aun tras reiniciar.
export async function followUpBlockedUntil(tx: Prisma.TransactionClient, now: Date, phase: "generate" | "send") {
  const reset = dailyResetAt(now);
  const start = +reset - day;
  const since = new Date(Math.min(start, +now - 600_000));
  const events = phase === "generate"
    ? (await tx.waAgentRun.findMany({ where: { trigger: "followup", startedAt: { gte: since } },
      orderBy: { startedAt: "desc" }, take: dailyLimit, select: { id: true, startedAt: true } }))
      .map(r => ({ id: r.id, at: r.startedAt }))
    : (await tx.waOutbox.findMany({ where: { agentRun: { trigger: "followup" }, socketWriteAt: { gte: since } },
      orderBy: { socketWriteAt: "desc" }, take: dailyLimit, select: { id: true, socketWriteAt: true } }))
      .map(r => ({ id: r.id, at: r.socketWriteAt! }));
  if (!events.length) return null;
  const [last] = events;
  const jitter = createHash("sha256").update(last.id).digest().readUInt32BE() % 300_000;
  const spacing = +last.at + 300_000 + jitter;
  const capped = events.length === dailyLimit && +events[dailyLimit - 1].at >= start;
  const until = Math.max(spacing, capped ? +reset : 0);
  return until > +now ? new Date(until) : null;
}
