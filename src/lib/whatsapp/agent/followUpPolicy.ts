// Escribir followUpDays y followUpNeedsApproval exclusivamente con
// updateFollowUpSettings dentro de storeTransaction, antes de tomar chats.
// Un cambio de intervalos invalida también los textos ya preparados.
import { Prisma, type WaAgentMode, type WaAgentSettings, type WaChat } from "@prisma/client";
import { createHash } from "node:crypto";
import { db } from "@/lib/db";
import { databaseNow } from "../store/clock";
import { lockFollowUps, lockQueue } from "../store/locks";
import { settings } from "./schedule";
import { businessZone } from "./businessZone";
import { salesWindows, salesWindowsSchema, validSalesDays, type SalesWindows } from "./salesPolicy";
import { canonicalWindows, reschedules, salesChanges, type SalesConfigValue } from "./salesConfig";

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
// Sólo las de soporte: la venta proactiva tiene su propio reinicio.
async function restartSilence(tx: Prisma.TransactionClient, within?: string[]) {
  const { chatIds, outboxIds } = await lockQueue(tx, Prisma.sql`
    o.status IN ('proposed', 'queued') AND o."socketWriteAt" IS NULL
    AND EXISTS (SELECT 1 FROM "WaAgentRun" r WHERE r.id = o."agentRunId" AND r.trigger = 'followup' AND r.mode = 'support')
  `, Prisma.sql`c."agentMode" = 'support'`, within);
  if (chatIds.length) await tx.waChat.updateMany({
    where: { id: { in: chatIds }, agentMode: "support" },
    data: { followUpAnchorAt: await databaseNow(tx), nextFollowUpAt: null },
  });
  if (outboxIds.length) await tx.waOutbox.updateMany({
    where: { id: { in: outboxIds } }, data: { status: "cancelled", cancelReason: "superseded" },
  });
}

// Venta: cancelar sus propuestas sin enviar y recalcular la próxima fecha.
// Incluye el tecleo (sending sin socketWriteAt). El aviso 876 y el chat
// serializan la cancelación con la última comprobación antes de escribir.
// No mueve el ancla: cambiar los ajustes no abre conversaciones nuevas.
async function restartSales(tx: Prisma.TransactionClient, within?: string[]) {
  const { chatIds, outboxIds } = await lockQueue(tx, Prisma.sql`
    o.status IN ('proposed', 'queued', 'sending') AND o."socketWriteAt" IS NULL
    AND EXISTS (SELECT 1 FROM "WaAgentRun" r WHERE r.id = o."agentRunId" AND r.trigger = 'followup' AND r.mode = 'sales')
  `, Prisma.sql`c."agentMode" = 'sales' AND c."nextFollowUpAt" IS NOT NULL`, within);
  if (chatIds.length) await tx.waChat.updateMany({ where: { id: { in: chatIds } }, data: { nextFollowUpAt: null } });
  if (outboxIds.length) await tx.waOutbox.updateMany({
    where: { id: { in: outboxIds } }, data: { status: "cancelled", cancelReason: "superseded" },
  });
}

export type SalesInput = {
  enabled: boolean; opening: boolean; halfOpen: boolean; days: number[]; close: boolean; closeDay: number;
  windows: SalesWindows; dailyCap: number; spacingMin: number; spacingMax: number;
  /** Confirmación explícita de los riesgos; obligatoria la primera vez que se activa. */
  acceptRisk?: boolean;
};
export const SALES_CAP_MAX = 50;

export function validSalesInput(input: SalesInput) {
  return typeof input.enabled === "boolean" && typeof input.opening === "boolean" && typeof input.halfOpen === "boolean" &&
    typeof input.close === "boolean" && validSalesDays(input.days, input.closeDay) &&
    salesWindowsSchema.safeParse(input.windows).success &&
    Number.isInteger(input.dailyCap) && input.dailyCap >= 1 && input.dailyCap <= SALES_CAP_MAX &&
    Number.isInteger(input.spacingMin) && Number.isInteger(input.spacingMax) &&
    input.spacingMin >= 1 && input.spacingMax <= 60 && input.spacingMin <= input.spacingMax;
}

/** La configuración de venta guardada, en la forma que compara salesChanges. */
export function storedSales(row: WaAgentSettings): SalesConfigValue {
  return {
    enabled: row.salesFollowUpEnabled, opening: row.salesOpening, halfOpen: row.salesHalfOpen, days: row.salesFollowUpDays,
    close: row.salesClose, closeDay: row.salesCloseDay, windows: salesWindows(row.salesWindows), dailyCap: row.salesDailyCap,
    spacingMin: row.salesSpacingMinMinutes, spacingMax: row.salesSpacingMaxMinutes,
  };
}

/**
 * Única vía de escritura de los ajustes de seguimiento (soporte y venta).
 * Devuelve si la venta cambió. Se compara por valor: guardar la misma
 * configuración (aunque llegue con otro orden de claves) no escribe ni cancela nada.
 */
export async function updateFollowUpSettings(tx: Prisma.TransactionClient, input: {
  followUpDays?: number[]; followUpNeedsApproval?: boolean; sales?: SalesInput;
}, within?: string[]): Promise<{ salesChanged: boolean }> {
  const { followUpDays, followUpNeedsApproval, sales } = input;
  if (followUpDays !== undefined && !validFollowUpDays(followUpDays)) throw new RangeError("WA_INVALID_FOLLOW_UP_DAYS");
  if (followUpNeedsApproval !== undefined && typeof followUpNeedsApproval !== "boolean")
    throw new TypeError("WA_INVALID_FOLLOW_UP_APPROVAL");
  if (sales !== undefined && !validSalesInput(sales)) throw new RangeError("WA_INVALID_SALES_SETTINGS");

  await lockFollowUpSettings(tx);
  const current = await settings(tx);
  const changed = followUpDays !== undefined && (followUpDays.length !== current.followUpDays.length ||
    followUpDays.some((value, i) => value !== current.followUpDays[i]));
  const supportApproval = followUpNeedsApproval !== undefined && followUpNeedsApproval !== current.followUpNeedsApproval;
  if (changed || supportApproval) {
    await tx.waAgentSettings.update({ where: { id: current.id }, data: { followUpDays, followUpNeedsApproval } });
    if (changed) await restartSilence(tx, within);
  }
  if (!sales) return { salesChanged: false };
  if (sales.enabled && !current.salesRiskAcceptedAt && sales.acceptRisk !== true) throw new RangeError("WA_SALES_RISK_NOT_ACCEPTED");
  const next: SalesConfigValue = {
    enabled: sales.enabled, opening: sales.opening, halfOpen: sales.halfOpen, days: sales.days, close: sales.close,
    closeDay: sales.closeDay, windows: canonicalWindows(sales.windows), dailyCap: sales.dailyCap,
    spacingMin: sales.spacingMin, spacingMax: sales.spacingMax,
  };
  const changes = salesChanges(storedSales(current), next);
  if (!changes.length) return { salesChanged: false };
  const now = await databaseNow(tx);
  await tx.waAgentSettings.update({ where: { id: current.id }, data: {
    salesFollowUpEnabled: next.enabled, salesOpening: next.opening, salesHalfOpen: next.halfOpen,
    salesFollowUpDays: next.days, salesClose: next.close, salesCloseDay: next.closeDay,
    salesWindows: next.windows as Prisma.InputJsonValue, salesDailyCap: next.dailyCap,
    salesSpacingMinMinutes: next.spacingMin, salesSpacingMaxMinutes: next.spacingMax,
    ...(next.enabled && !current.salesRiskAcceptedAt ? { salesRiskAcceptedAt: now } : {}),
    ...(next.enabled && !current.salesFollowUpEnabled ? { salesEnabledAt: now } : {}),
  } });
  // El calendario, las franjas o el interruptor cambiaron: lo pendiente ya no vale.
  // El tope y la separación no: se aplican al generar y al enviar.
  if (reschedules(changes)) await restartSales(tx, within);
  return { salesChanged: true };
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
type Pace = { cap: number; minMs: number; spreadMs: number };
const supportPace: Pace = { cap: dailyLimit, minMs: 300_000, spreadMs: 300_000 };
export function salesPace(config: Pick<WaAgentSettings, "salesDailyCap" | "salesSpacingMinMinutes" | "salesSpacingMaxMinutes">): Pace {
  const min = config.salesSpacingMinMinutes * 60_000;
  return { cap: config.salesDailyCap, minMs: min, spreadMs: Math.max(1, config.salesSpacingMaxMinutes * 60_000 - min) };
}

export async function followUpBlockedUntil(tx: Prisma.TransactionClient, now: Date,
  phase: "generate" | "send", hours: Prisma.JsonValue, mode: WaAgentMode = "support", pace: Pace = supportPace) {
  const zone = businessZone(hours);
  // Convertir ambas medianoches locales por separado. Con cambio de hora
  // el día del negocio puede tener 23 o 25 horas.
  const [bounds] = await tx.$queryRaw<{ start: Date; reset: Date }[]>`
    SELECT midnight AT TIME ZONE ${zone} AS start,
           (midnight + interval '1 day') AT TIME ZONE ${zone} AS reset
      FROM (SELECT date_trunc('day', ${now}::timestamptz AT TIME ZONE ${zone}) AS midnight) d`;
  const since = new Date(Math.min(+bounds.start, +now - 600_000));
  const events = phase === "generate"
    ? (await tx.waAgentRun.findMany({ where: { trigger: "followup", mode, startedAt: { gte: since } },
      orderBy: { startedAt: "desc" }, take: pace.cap, select: { id: true, startedAt: true } }))
      .map(r => ({ id: r.id, at: r.startedAt }))
    : (await tx.waOutbox.findMany({ where: { agentRun: { trigger: "followup", mode }, socketWriteAt: { gte: since } },
      orderBy: { socketWriteAt: "desc" }, take: pace.cap, select: { id: true, socketWriteAt: true } }))
      .map(r => ({ id: r.id, at: r.socketWriteAt! }));
  if (!events.length) return null;
  const [last] = events;
  const jitter = createHash("sha256").update(last.id).digest().readUInt32BE() % pace.spreadMs;
  const spacing = +last.at + pace.minMs + jitter;
  const capped = events.length === pace.cap && +events[pace.cap - 1].at >= +bounds.start;
  const until = Math.max(spacing, capped ? +bounds.reset : 0);
  return until > +now ? new Date(until) : null;
}
