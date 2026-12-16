// Escribir followUpDays y followUpNeedsApproval exclusivamente con
// updateFollowUpSettings dentro de storeTransaction, antes de tomar chats.
// Un cambio de intervalos invalida también los textos ya preparados.
import { Prisma, type WaAgentSettings, type WaChat } from "@prisma/client";
import { createHash } from "node:crypto";
import { db } from "@/lib/db";
import { databaseNow } from "../store/clock";
import { lockFollowUps, lockQueue } from "../store/locks";
import { settings } from "./schedule";
import { businessZone } from "./businessZone";

const day = 86_400_000;
const dailyLimit = 20;
const failureLimit = 3;

// db push no instala los triggers de las migraciones. Consultar la misma
// tabla que resuelve Prisma, también si hay varios esquemas en la base.
export async function hasFollowUpTrigger(tx: Prisma.TransactionClient = db) {
  const [row] = await tx.$queryRaw<{ installed: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM pg_trigger
      WHERE tgrelid = '"WaChat"'::regclass AND tgname = 'wa_anchor_follow_up'
        AND tgenabled IN ('O', 'A') AND NOT tgisinternal) AS installed`;
  return row.installed;
}

export async function followUpApiStatus(config: Pick<WaAgentSettings, "followUpBlockedAt">, tx: Prisma.TransactionClient = db) {
  if (!await hasFollowUpTrigger(tx)) return "missing_trigger" as const;
  return config.followUpBlockedAt ? "api_4xx" as const : "ok" as const;
}

// El panel puede tener la fila de ajustes bloqueada en su transacción.
// Tomarla antes del aviso también al registrar un fallo, nunca bajo el chat.
export async function lockFollowUpSettings(tx: Prisma.TransactionClient) {
  await tx.$queryRaw`SELECT id FROM "WaAgentSettings" WHERE id = 'platform' FOR UPDATE`;
  await lockFollowUps(tx);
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

// lockQueue usa lockChatIds en orden de id antes de bloquear los hijos.
// Cancelar también propuestas de chats que desde entonces dejaron soporte.
// `within`: el conjunto que el llamador ya bloqueó (locks.ts). Un chat que pasa
// a soporte después lo ancla el disparador wa_anchor_follow_up.
async function restartSilence(tx: Prisma.TransactionClient, within?: string[]) {
  const { chatIds, outboxIds } = await lockQueue(tx, Prisma.sql`
    o.status IN ('proposed', 'queued') AND o."socketWriteAt" IS NULL
    AND EXISTS (SELECT 1 FROM "WaAgentRun" r WHERE r.id = o."agentRunId" AND r.trigger = 'followup')
  `, Prisma.sql`c."agentMode" = 'support'`, within);
  if (chatIds.length) await tx.waChat.updateMany({
    where: { id: { in: chatIds }, agentMode: "support" },
    data: { followUpAnchorAt: await databaseNow(tx), nextFollowUpAt: null },
  });
  if (outboxIds.length) await tx.waOutbox.updateMany({
    where: { id: { in: outboxIds } }, data: { status: "cancelled", cancelReason: "superseded" },
  });
}

export async function updateFollowUpSettings(tx: Prisma.TransactionClient, input: {
  followUpDays?: number[]; followUpNeedsApproval?: boolean;
}, within?: string[]): Promise<void> {
  const { followUpDays, followUpNeedsApproval } = input;
  if (followUpDays !== undefined && !validFollowUpDays(followUpDays)) throw new RangeError("WA_INVALID_FOLLOW_UP_DAYS");
  if (followUpNeedsApproval !== undefined && typeof followUpNeedsApproval !== "boolean")
    throw new TypeError("WA_INVALID_FOLLOW_UP_APPROVAL");

  await lockFollowUpSettings(tx);
  const current = await settings(tx);
  const changed = followUpDays !== undefined && (followUpDays.length !== current.followUpDays.length ||
    followUpDays.some((value, i) => value !== current.followUpDays[i]));
  if (!changed && (followUpNeedsApproval === undefined || followUpNeedsApproval === current.followUpNeedsApproval)) return;
  await tx.waAgentSettings.update({ where: { id: current.id }, data: { followUpDays, followUpNeedsApproval } });
  if (changed) await restartSilence(tx, within);
}

// Acción explícita de Ajustes después de corregir la causa. Guardar otros
// campos o reiniciar el worker no levanta el bloqueo.
export async function resetFollowUpApiFailures(tx: Prisma.TransactionClient) {
  await lockFollowUpSettings(tx);
  const reset = await tx.waAgentSettings.updateMany({
    where: { id: "platform", followUpBlockedAt: { not: null } },
    data: { followUpApiFailures: 0, followUpBlockedAt: null },
  });
  if (reset.count) await restartSilence(tx);
  return reset;
}

export function validFollowUpDays(days: number[]) {
  return Array.isArray(days) && days.length <= 3 && Array.from(days).every(n => Number.isInteger(n) && n >= 1 && n <= 365);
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
