import { Prisma, type WaEffort } from "@prisma/client";
import { z } from "zod";
import { encrypt, tryDecrypt } from "@/lib/crypto";
import { db } from "@/lib/db";
import { followUpApiStatus, resetFollowUpApiFailures } from "../agent/followUpPolicy";
import { readConnection, writeConnection } from "../store/connection";
import { lockChatIds, lockFollowUps } from "../store/locks";
import { HEARTBEAT_STALE_MS } from "./connectionState";
import { PanelError, rethrowStoreError } from "./errors";
import { storeTransaction } from "../store/retry";

/** El agente existe (tanda 5): el dueño puede encenderlo y apagarlo. */
export const WHATSAPP_AGENT_AVAILABLE = true;

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const satisfies readonly WaEffort[];

/** Sin saltos de línea, tabuladores, controles ni marcas de dirección del texto. */
export const SINGLE_LINE = /^[^\p{Cc}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069]*$/u;

const time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);

export function isTimeZone(value: string) {
  if (!/^[A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+$/.test(value) && value !== "UTC") return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/**
 * Horario de respuesta. Admite rangos nocturnos (fin antes que inicio) y,
 * como el agente, dos extremos iguales significan «todo el día».
 */
export const businessHoursSchema = z.object({
  start: time,
  end: time,
  timeZone: z.string().max(64).refine(isTimeZone),
}).strict();

export type BusinessHours = z.infer<typeof businessHoursSchema>;
export const DEFAULT_BUSINESS_HOURS: BusinessHours = { start: "07:00", end: "22:00", timeZone: "America/Bogota" };

export type FollowUpApiStatus = ReturnType<typeof followUpApiStatus>;

/** Seguimiento en soporte: de 0 a 3 intervalos de 1 a 365 días ([] = apagado). */
export const FOLLOW_UP_MAX = 3;
export const followUpDaysSchema = z.array(z.number().int().min(1).max(365)).max(FOLLOW_UP_MAX);

/**
 * Contrato de WaAgentSettings. Los dos campos de seguimiento son opcionales:
 * si faltan, no cambian. Pasar a enviar seguimientos SIN aprobación exige
 * `confirmAutoSend: true` (el panel lo pide en un diálogo aparte).
 */
export const settingsSchema = z.object({
  // Entra al contexto del agente: una sola línea, sin caracteres de control.
  agentName: z.string().trim().max(40).regex(SINGLE_LINE).nullable(),
  effort: z.enum(EFFORTS),
  // Para dejar de responder están el interruptor global y el presupuesto diario en 0.
  maxRunsPerHour: z.number().int().min(1).max(120),
  maxRepliesPerWindow: z.number().int().min(1).max(50),
  loopWindowMinutes: z.number().int().min(1).max(1440),
  debounceSeconds: z.number().int().min(0).max(600),
  maxDebounceSeconds: z.number().int().min(0).max(3600),
  pauseHoursAfterHuman: z.number().int().min(0).max(720).nullable(),
  businessHours: businessHoursSchema,
  dailyBudgetRuns: z.number().int().min(0).max(10_000),
  markReadOnReply: z.boolean(),
  approvedFacts: z.string().max(8000),
  followUpDays: followUpDaysSchema.optional(),
  followUpNeedsApproval: z.boolean().optional(),
  confirmAutoSend: z.literal(true).optional(),
}).strict().refine(value => value.maxDebounceSeconds >= value.debounceSeconds, { path: ["maxDebounceSeconds"] });

type ParsedSettings = z.infer<typeof settingsSchema>;
export type SettingsInput = Omit<ParsedSettings, "followUpDays" | "followUpNeedsApproval" | "confirmAutoSend"> & {
  followUpDays: number[];
  followUpNeedsApproval: boolean;
};
export type AgentSettings = SettingsInput & {
  /** Estado del agente para seguimientos (p. ej. «api_4xx»: detenidos por errores del servicio de IA). */
  followUpApi: FollowUpApiStatus;
  followUpBlockedAt: string | null;
  approvedFactsVersion: number;
  agentEnabled: boolean;
  agentAvailable: boolean;
};

async function ensureSettings() {
  await db.waAgentSettings.createMany({ data: [{ id: "platform" }], skipDuplicates: true });
  return db.waAgentSettings.findUniqueOrThrow({ where: { id: "platform" } });
}

function businessHours(value: unknown): BusinessHours {
  const parsed = businessHoursSchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_BUSINESS_HOURS;
}

export async function readSettings(): Promise<AgentSettings> {
  const [row, connection] = await Promise.all([ensureSettings(), readConnection()]);
  return {
    agentName: row.agentName,
    effort: row.effort,
    maxRunsPerHour: row.maxRunsPerHour,
    maxRepliesPerWindow: row.maxRepliesPerWindow,
    loopWindowMinutes: row.loopWindowMinutes,
    debounceSeconds: row.debounceSeconds,
    maxDebounceSeconds: row.maxDebounceSeconds,
    pauseHoursAfterHuman: row.pauseHoursAfterHuman,
    businessHours: businessHours(row.businessHours),
    dailyBudgetRuns: row.dailyBudgetRuns,
    markReadOnReply: row.markReadOnReply,
    approvedFacts: tryDecrypt(row.approvedFactsEnc) ?? "",
    // Una lista guardada fuera de rango la trata el agente como apagada.
    followUpDays: followUpDaysSchema.safeParse(row.followUpDays).success ? row.followUpDays : [],
    followUpNeedsApproval: row.followUpNeedsApproval,
    followUpApi: followUpApiStatus(row),
    followUpBlockedAt: row.followUpBlockedAt?.toISOString() ?? null,
    approvedFactsVersion: row.approvedFactsVersion,
    agentEnabled: connection.agentEnabled,
    agentAvailable: WHATSAPP_AGENT_AVAILABLE,
  };
}

/**
 * ADAPTADOR TEMPORAL (T6) — misma firma que `updateFollowUpSettings(tx, …)`
 * que Codex añade en agent/followUpPolicy.ts. Al rebasar sobre ese commit:
 * borrar esta función y su auxiliar e importarla de allí (la prueba estática
 * del almacén prohíbe que panel/** escriba estos campos por su cuenta).
 * Aquí sólo escribe y, si cambia la lista, cancela las propuestas de
 * seguimiento pendientes; el reanclaje de los chats lo hará la real.
 */
async function updateFollowUpSettings(tx: Prisma.TransactionClient, input: { followUpDays?: number[]; followUpNeedsApproval?: boolean }) {
  if (input.followUpDays) await cancelFollowUpProposals(tx);
  await tx.waAgentSettings.update({ where: { id: "platform" }, data: input });
}

/** Parte del adaptador: cancela las propuestas de seguimiento pendientes (no las respuestas del agente). */
async function cancelFollowUpProposals(tx: Prisma.TransactionClient) {
  await lockFollowUps(tx);
  const pending = Prisma.sql`o.status = 'proposed' AND EXISTS (
    SELECT 1 FROM "WaAgentRun" r WHERE r.id = o."agentRunId" AND r.trigger = 'followup')`;
  const chatIds = await lockChatIds(tx, Prisma.sql`EXISTS (SELECT 1 FROM "WaOutbox" o WHERE o."chatId" = c.id AND ${pending})`);
  if (!chatIds.length) return;
  await tx.waOutbox.updateMany({
    where: { chatId: { in: chatIds }, status: "proposed", agentRun: { trigger: "followup" } },
    data: { status: "cancelled", cancelReason: "manual" },
  });
}

/**
 * Reanuda los seguimientos detenidos por errores permanentes del servicio de
 * IA (acción explícita del dueño). Devuelve si había algo que reanudar.
 */
export async function resumeFollowUps() {
  const { count } = await storeTransaction(tx => resetFollowUpApiFailures(tx));
  return { resumed: count > 0, settings: await readSettings() };
}

/** Nombres de los campos inválidos (para marcar cada uno en la pantalla). */
export function invalidFields(error: z.ZodError): string[] {
  return [...new Set(error.issues.map(issue => String(issue.path[0] ?? "form")))];
}

/** Guarda los ajustes. Devuelve sólo los NOMBRES de los campos que cambiaron. */
export async function updateSettings(input: unknown) {
  const parsed = settingsSchema.safeParse(input);
  if (!parsed.success) throw new PanelError("invalid", invalidFields(parsed.error));
  const { confirmAutoSend, ...data } = parsed.data;
  const current = await readSettings();
  const next: SettingsInput = {
    ...data, agentName: data.agentName || null,
    followUpDays: data.followUpDays ?? current.followUpDays,
    followUpNeedsApproval: data.followUpNeedsApproval ?? current.followUpNeedsApproval,
  };
  // Que los seguimientos salgan solos es un riesgo (bloqueo por WhatsApp):
  // el cambio exige confirmación explícita además del diálogo del panel.
  if (current.followUpNeedsApproval && !next.followUpNeedsApproval && !confirmAutoSend) {
    throw new PanelError("invalid", ["followUpNeedsApproval"]);
  }
  const changed = (Object.keys(next) as (keyof SettingsInput)[])
    .filter(key => JSON.stringify(next[key]) !== JSON.stringify(current[key]));
  if (!changed.length) return { changed, settings: current };
  const { businessHours: hours, approvedFacts, followUpDays, followUpNeedsApproval, ...rest } = next;
  // Los campos de seguimiento sólo los escribe updateFollowUpSettings del
  // agente: valida, reancla los chats de soporte y cancela lo pendiente.
  const followUpChange = {
    ...(changed.includes("followUpDays") ? { followUpDays } : {}),
    ...(changed.includes("followUpNeedsApproval") ? { followUpNeedsApproval } : {}),
  };
  await storeTransaction(async tx => {
    if (Object.keys(followUpChange).length) await updateFollowUpSettings(tx, followUpChange);
    await tx.waAgentSettings.update({
      where: { id: "platform" },
      data: {
        ...rest,
        approvedFactsEnc: approvedFacts ? encrypt(approvedFacts) : null,
        businessHours: hours as Prisma.InputJsonValue,
        ...(changed.includes("approvedFacts") ? { approvedFactsVersion: { increment: 1 } } : {}),
      },
    });
  });
  return { changed, settings: await readSettings() };
}

/**
 * Interruptor global del agente.
 * - Encender: en UNA transacción con la fila de conexión bloqueada, el panel
 *   exige además latido vigente (reloj de PostgreSQL) y escribe con
 *   `writeConnection(…, tx)`, que comprueba la sesión abierta y la baja
 *   pendiente bajo el mismo bloqueo.
 * - Apagar: lo hace el almacén, que también cancela lo que el agente tenga
 *   en curso o en cola. Desvincular (requestDisconnect) también lo apaga.
 * Ambas se repiten enteras ante 40P01/40001.
 */
export async function setAgentEnabled(enabled: boolean) {
  if (enabled && !WHATSAPP_AGENT_AVAILABLE) throw new PanelError("agent_unavailable");
  try {
    if (!enabled) await writeConnection({ agentEnabled: false });
    else {
      await readConnection();
      await storeTransaction(async tx => {
        const [row] = await tx.$queryRaw<{ ok: boolean }[]>`
          SELECT ("ownerUserId" IS NOT NULL AND "lastHeartbeatAt" IS NOT NULL
                  AND "lastHeartbeatAt" > (clock_timestamp() AT TIME ZONE 'UTC') - ${HEARTBEAT_STALE_MS} * interval '1 millisecond') AS ok
            FROM "WaConnection" WHERE id = 'platform' FOR UPDATE`;
        if (!row?.ok) throw new PanelError("not_connected");
        await writeConnection({ agentEnabled: true }, tx);
      });
    }
  } catch (error) {
    if (error instanceof PanelError) throw error;
    rethrowStoreError(error);
  }
  return readSettings();
}
