import { Prisma, type WaEffort } from "@prisma/client";
import { z } from "zod";
import { encrypt, tryDecrypt } from "@/lib/crypto";
import { db } from "@/lib/db";
import { followUpApiStatus, lockFollowUpSettings, resetFollowUpApiFailures, storedSales, updateFollowUpSettings } from "../agent/followUpPolicy";
import { clearAllSummaries, hasSummaryTriggers, SUMMARY_DAILY_MAX, summaryChats, summaryUsage } from "../agent/summary";
import { lockChatIds } from "../store/locks";
import { hasSalesTrigger, salesWindows, salesWindowsSchema } from "../agent/salesPolicy";
import { reschedules, salesChanges } from "../agent/salesConfig";

const salesSchema = z.object({
  enabled: z.boolean(), opening: z.boolean(), halfOpen: z.boolean(),
  days: z.array(z.number().int().min(1).max(60)).min(1).max(3), close: z.boolean(), closeDay: z.number().int().min(2).max(120),
  windows: salesWindowsSchema, dailyCap: z.number().int().min(1).max(50),
  spacingMin: z.number().int().min(1).max(60), spacingMax: z.number().int().min(1).max(60),
}).strict();

import { readConnection, writeConnection } from "../store/connection";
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

export type FollowUpApiStatus = Awaited<ReturnType<typeof followUpApiStatus>>;

/** Seguimiento en soporte: de 0 a 3 intervalos de 1 a 365 días ([] = apagado). */
export const FOLLOW_UP_MAX = 3;
export const followUpDaysSchema = z.array(z.number().int().min(1).max(365)).max(FOLLOW_UP_MAX);

/** Lo que el panel vio de la sección de seguimiento (contra pestañas o formularios viejos). */
export const followUpBaseSchema = z.object({ days: followUpDaysSchema, needsApproval: z.boolean() }).strict();

/**
 * Contrato de WaAgentSettings. Los dos campos de seguimiento son opcionales:
 * el cliente los manda sólo si el dueño los cambió, junto con `followUpBase`
 * (lo que vio); si lo guardado ya es otro, 409 sin escribir nada. Pasar a
 * enviar seguimientos sin aprobación (encendido y sin aprobación cuando
 * antes no lo estaba) exige `confirmAutoSend: true`.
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
  followUpBase: followUpBaseSchema.optional(),
  confirmAutoSend: z.literal(true).optional(),
  // Opcionales: una pestaña anterior a los resúmenes no los cambia.
  summariesEnabled: z.boolean().optional(),
  summaryDailyLimit: z.number().int().min(0).max(SUMMARY_DAILY_MAX).optional(),
  // Venta proactiva (apagada). Opcional: una pestaña anterior no la cambia.
  // El panel la manda sólo si el dueño la cambió, con `salesBase` (lo que vio):
  // si lo guardado ya es otro, 409 sin escribir nada.
  sales: salesSchema.optional(),
  salesBase: salesSchema.optional(),
  /** Confirmación explícita de los riesgos; la primera vez que se activa. */
  confirmSalesRisk: z.literal(true).optional(),
}).strict().refine(value => value.maxDebounceSeconds >= value.debounceSeconds, { path: ["maxDebounceSeconds"] });

type ParsedSettings = z.infer<typeof settingsSchema>;
export type SettingsInput = Omit<ParsedSettings, "followUpDays" | "followUpNeedsApproval" | "followUpBase" | "confirmAutoSend"
  | "summariesEnabled" | "summaryDailyLimit"> & {
  followUpDays: number[];
  followUpNeedsApproval: boolean;
  /** Resumen cifrado por chat para el agente (apagado por defecto). */
  summariesEnabled: boolean;
  summaryDailyLimit: number;
};
export type SalesView = z.infer<typeof salesSchema> & { riskAccepted: boolean;
  /** «missing»: falta el disparador ampliado a venta; no se programa ni envía nada. */
  trigger: "ok" | "missing" };
export type AgentSettings = SettingsInput & {
  sales: SalesView;
  /** Contactos de venta pendientes (propuestos o en cola sin enviar) que cancelaría cambiar el calendario. */
  pendingSales: number;
  /** Estado del agente para seguimientos (p. ej. «api_4xx»: detenidos por errores del servicio de IA). */
  followUpApi: FollowUpApiStatus;
  followUpBlockedAt: string | null;
  /** Seguimientos pendientes (propuestos o en cola sin enviar) que cancelaría cambiar las esperas o reanudar. */
  pendingFollowUps: number;
  approvedFactsVersion: number;
  agentEnabled: boolean;
  agentAvailable: boolean;
  /** Resúmenes actualizados hoy (día del negocio). */
  summariesToday: number;
  /** «missing»: faltan los disparadores del resumen; los resúmenes no se usan. */
  summaryTriggers: "ok" | "missing";
};

async function ensureSettings() {
  await db.waAgentSettings.createMany({ data: [{ id: "platform" }], skipDuplicates: true });
  return db.waAgentSettings.findUniqueOrThrow({ where: { id: "platform" } });
}

function businessHours(value: unknown): BusinessHours {
  const parsed = businessHoursSchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_BUSINESS_HOURS;
}

type SettingsRow = Prisma.WaAgentSettingsGetPayload<object>;

/** Los campos editables tal como están guardados. */
function editable(row: SettingsRow): SettingsInput {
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
    summariesEnabled: row.summariesEnabled,
    summaryDailyLimit: row.summaryDailyLimit,
  };
}

/** Lo mismo que cancela el agente al cambiar las esperas o reanudar (restartSilence: sólo soporte). */
function pendingFollowUpCount() {
  return db.waOutbox.count({
    where: { status: { in: ["proposed", "queued"] }, socketWriteAt: null, agentRun: { trigger: "followup", mode: "support" } },
  });
}

export async function readSettings(): Promise<AgentSettings> {
  const [row, connection, pending] = await Promise.all([ensureSettings(), readConnection(), pendingFollowUpCount()]);
  const summaries = await summaryUsage();
  return {
    ...editable(row),
    followUpApi: await followUpApiStatus(row),
    followUpBlockedAt: row.followUpBlockedAt?.toISOString() ?? null,
    pendingFollowUps: pending,
    approvedFactsVersion: row.approvedFactsVersion,
    agentEnabled: connection.agentEnabled,
    agentAvailable: WHATSAPP_AGENT_AVAILABLE,
    summariesToday: summaries.today,
    summaryTriggers: await hasSummaryTriggers() ? "ok" : "missing",
    sales: {
      enabled: row.salesFollowUpEnabled, riskAccepted: !!row.salesRiskAcceptedAt, opening: row.salesOpening,
      halfOpen: row.salesHalfOpen, days: row.salesFollowUpDays, close: row.salesClose, closeDay: row.salesCloseDay,
      windows: salesWindows(row.salesWindows), dailyCap: row.salesDailyCap,
      spacingMin: row.salesSpacingMinMinutes, spacingMax: row.salesSpacingMaxMinutes,
      trigger: await hasSalesTrigger(db) ? "ok" : "missing",
    },
    pendingSales: await db.waOutbox.count({ where: { status: { in: ["proposed", "queued", "sending"] }, socketWriteAt: null,
      agentRun: { trigger: "followup", mode: "sales" } } }),
  };
}

const sameDays = (a: number[], b: number[]) => a.length === b.length && a.every((day, i) => day === b[i]);
/** Encendido y sin aprobación: los seguimientos salen solos. */
const autoSend = (days: number[], needsApproval: boolean) => days.length > 0 && !needsApproval;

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

/**
 * Guarda los ajustes. Devuelve sólo los NOMBRES de los campos que cambiaron.
 * Todo se lee, valida y escribe en UNA transacción, con la fila de ajustes y
 * el aviso de seguimientos bloqueados antes de cualquier chat.
 */
export async function updateSettings(input: unknown) {
  const parsed = settingsSchema.safeParse(input);
  if (!parsed.success) throw new PanelError("invalid", invalidFields(parsed.error));
  const { confirmAutoSend, followUpBase, followUpDays: daysIn, followUpNeedsApproval: approvalIn, sales, salesBase, confirmSalesRisk,
    ...data } = parsed.data;
  const touchesFollowUp = daysIn !== undefined || approvalIn !== undefined;
  if (touchesFollowUp && !followUpBase) throw new PanelError("invalid", ["followUpBase"]);
  await ensureSettings();
  const changed = await storeTransaction(async tx => {
    await lockFollowUpSettings(tx);
    const row = await tx.waAgentSettings.findUniqueOrThrow({ where: { id: "platform" } });
    const current = editable(row);
    // Venta: otra pestaña la cambió después de que el dueño la leyera.
    if (salesBase && salesChanges(storedSales(row), salesBase).length) throw new PanelError("settings_conflict");
    const salesReschedules = !!sales && reschedules(salesChanges(storedSales(row), sales));
    const followUpChange: { followUpDays?: number[]; followUpNeedsApproval?: boolean } = {};
    if (touchesFollowUp && followUpBase) {
      // Otra pestaña o un formulario viejo: no pisar lo que el dueño ve distinto.
      if (!sameDays(followUpBase.days, current.followUpDays) || followUpBase.needsApproval !== current.followUpNeedsApproval) {
        throw new PanelError("settings_conflict");
      }
      const days = daysIn ?? current.followUpDays;
      // Apagado siempre queda «con aprobación»: reencender nunca reactiva solo el envío automático.
      const needsApproval = days.length ? approvalIn ?? current.followUpNeedsApproval : true;
      if (autoSend(days, needsApproval) && !autoSend(current.followUpDays, current.followUpNeedsApproval) && !confirmAutoSend) {
        throw new PanelError("invalid", ["followUpNeedsApproval"]);
      }
      if (!sameDays(days, current.followUpDays)) followUpChange.followUpDays = days;
      if (needsApproval !== current.followUpNeedsApproval) followUpChange.followUpNeedsApproval = needsApproval;
    }
    const next = {
      ...data, agentName: data.agentName || null,
      summariesEnabled: data.summariesEnabled ?? current.summariesEnabled,
      summaryDailyLimit: data.summaryDailyLimit ?? current.summaryDailyLimit,
    };
    const others = (Object.keys(next) as (keyof typeof next)[])
      .filter(key => JSON.stringify(next[key]) !== JSON.stringify(current[key]));
    const toggled = current.summariesEnabled !== next.summariesEnabled;
    const disabling = current.summariesEnabled && !next.summariesEnabled;
    // locks.ts: antes de escribir, bloquear en orden de id la UNIÓN de todos
    // los chats que tocarán el reinicio de seguimientos y el borrado de
    // resúmenes. Dos conjuntos bloqueados por separado se cruzaban con una
    // fusión (40P01).
    const sets = [
      ...(followUpChange.followUpDays ? [Prisma.sql`(c."agentMode" = 'support' OR EXISTS (SELECT 1 FROM "WaOutbox" o
        WHERE o."chatId" = c.id AND o.status IN ('proposed', 'queued') AND o."socketWriteAt" IS NULL
          AND EXISTS (SELECT 1 FROM "WaAgentRun" r WHERE r.id = o."agentRunId" AND r.trigger = 'followup')))`] : []),
      ...(disabling ? [summaryChats] : []),
      // Los mismos chats que reinicia restartSales (venta con fecha o con un contacto sin enviar).
      ...(salesReschedules ? [Prisma.sql`((c."agentMode" = 'sales' AND c."nextFollowUpAt" IS NOT NULL) OR EXISTS (SELECT 1 FROM "WaOutbox" o
        WHERE o."chatId" = c.id AND o.status IN ('proposed', 'queued', 'sending') AND o."socketWriteAt" IS NULL
          AND EXISTS (SELECT 1 FROM "WaAgentRun" r WHERE r.id = o."agentRunId" AND r.trigger = 'followup' AND r.mode = 'sales')))`] : []),
    ];
    // Una sola selección de padres; lo posterior se limita a `locked` (locks.ts).
    const locked = sets.length ? await lockChatIds(tx, Prisma.join(sets, " OR ")) : [];
    // Sólo updateFollowUpSettings del agente escribe los campos de seguimiento y de venta.
    let salesChanged = false;
    if (Object.keys(followUpChange).length || sales) {
      try {
        ({ salesChanged } = await updateFollowUpSettings(tx,
          { ...followUpChange, ...(sales ? { sales: { ...sales, acceptRisk: confirmSalesRisk } } : {}) }, locked));
      } catch (error) {
        if (error instanceof RangeError && error.message === "WA_SALES_RISK_NOT_ACCEPTED") throw new PanelError("invalid", ["salesRisk"]);
        if (error instanceof RangeError && error.message === "WA_INVALID_SALES_SETTINGS") throw new PanelError("invalid", ["sales"]);
        throw error;
      }
    }
    if (others.length) {
      const { businessHours: hours, approvedFacts, ...rest } = next;
      await tx.waAgentSettings.update({
        where: { id: "platform" },
        data: {
          ...rest,
          approvedFactsEnc: approvedFacts ? encrypt(approvedFacts) : null,
          businessHours: hours as Prisma.InputJsonValue,
          ...(others.includes("approvedFacts") ? { approvedFactsVersion: { increment: 1 } } : {}),
          // Nueva época: ningún trabajo de resumen anterior al cambio se guarda.
          ...(toggled ? { summaryGeneration: { increment: 1 } } : {}),
        },
      });
      // Apagar los resúmenes borra los guardados (minimización de datos).
      if (disabling) await clearAllSummaries(tx, locked);
    }
    return [...others, ...Object.keys(followUpChange), ...(salesChanged ? ["sales"] : [])] as string[];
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
