import type { Prisma, WaAgentSettings, WaChat } from "@prisma/client";
import { createHash } from "node:crypto";
import { businessZone } from "./businessZone";

const day = 86_400_000;
const dailyLimit = 20;
const failureLimit = 3;

export function followUpApiStatus(config: Pick<WaAgentSettings, "followUpBlockedAt">) {
  return config.followUpBlockedAt ? "api_4xx" as const : "ok" as const;
}

// Una sola racha por buzón. Ningún texto de la API se persiste.
export async function recordFollowUpResult(tx: Prisma.TransactionClient, config: WaAgentSettings,
  permanentFailure: boolean, now: Date) {
  if (!permanentFailure && !config.followUpApiFailures) return;
  const failures = permanentFailure ? config.followUpApiFailures + 1 : 0;
  await tx.waAgentSettings.updateMany({
    where: { id: config.id, followUpApiFailures: config.followUpApiFailures, followUpBlockedAt: null },
    data: { followUpApiFailures: failures, followUpBlockedAt: failures >= failureLimit ? now : null },
  });
}

// Acción explícita de Ajustes después de corregir la causa. Guardar otros
// campos o reiniciar el worker no levanta el bloqueo.
export async function resetFollowUpApiFailures(tx: Prisma.TransactionClient) {
  return tx.waAgentSettings.updateMany({
    where: { id: "platform", followUpBlockedAt: { not: null } },
    data: { followUpApiFailures: 0, followUpBlockedAt: null },
  });
}

export function validFollowUpDays(days: number[]) {
  return days.length <= 3 && days.every(n => Number.isInteger(n) && n >= 1 && n <= 365);
}

// El historial puede llegar después de asignar soporte o reanudarlo.
// Sus fechas nunca adelantan el primer contacto tras la habilitación.
export function silenceSince(chat: Pick<WaChat, "followUpAnchorAt">, last: Date) {
  return last > chat.followUpAnchorAt ? last : chat.followUpAnchorAt;
}

// Cada posición es un intervalo desde el último mensaje, no un día
// acumulado desde el primer contacto. Una configuración inválida se apaga.
export function followUpDue(at: Date, count: number, days: number[]) {
  return validFollowUpDays(days) && days[count] ? new Date(+at + days[count] * day) : null;
}

export function readyForFollowUp(chat: WaChat, days: number[], now: Date) {
  const due = chat.lastMessageAt && followUpDue(silenceSince(chat, chat.lastMessageAt), chat.followUpCount, days);
  return !!(due && due <= now && chat.lastInboundAt && chat.agentMode === "support" && chat.agentState === "idle" &&
    chat.kind === "individual" && chat.storage === "full" && !chat.identityConflictAt && !chat.optedOutAt);
}

// La aprobación puede agrupar propuestas de días distintos. Limitar por
// separado el gasto al crear y los contactos reales al escribir al socket.
// El id aleatorio de la última reserva fija la variación aun tras reiniciar.
export async function followUpBlockedUntil(tx: Prisma.TransactionClient, now: Date,
  phase: "generate" | "send", hours: Prisma.JsonValue) {
  const zone = businessZone(hours);
  // Convertir ambas medianoches locales por separado. Con cambio de hora
  // el día del negocio puede tener 23 o 25 horas.
  const [bounds] = await tx.$queryRaw<{ start: Date; reset: Date }[]>`
    SELECT midnight AT TIME ZONE ${zone} AS start,
           (midnight + interval '1 day') AT TIME ZONE ${zone} AS reset
      FROM (SELECT date_trunc('day', ${now}::timestamptz AT TIME ZONE ${zone}) AS midnight) d`;
  const since = new Date(Math.min(+bounds.start, +now - 600_000));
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
  const capped = events.length === dailyLimit && +events[dailyLimit - 1].at >= +bounds.start;
  const until = Math.max(spacing, capped ? +bounds.reset : 0);
  return until > +now ? new Date(until) : null;
}
