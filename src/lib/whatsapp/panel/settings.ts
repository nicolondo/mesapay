import { Prisma, type WaEffort } from "@prisma/client";
import { z } from "zod";
import { encrypt, tryDecrypt } from "@/lib/crypto";
import { db } from "@/lib/db";
import { readConnection, writeConnection } from "../store/connection";
import { deriveConnectionState } from "./connectionState";
import { PanelError } from "./errors";

/** El agente existe (tanda 5): el dueño puede encenderlo y apagarlo. */
export const WHATSAPP_AGENT_AVAILABLE = true;

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const satisfies readonly WaEffort[];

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

/** Contrato de WaAgentSettings (T5). Los reservados para seguimientos no se editan aquí. */
export const settingsSchema = z.object({
  agentName: z.string().trim().max(40).nullable(),
  effort: z.enum(EFFORTS),
  maxRunsPerHour: z.number().int().min(0).max(120),
  maxRepliesPerWindow: z.number().int().min(1).max(50),
  loopWindowMinutes: z.number().int().min(1).max(1440),
  debounceSeconds: z.number().int().min(0).max(600),
  maxDebounceSeconds: z.number().int().min(0).max(3600),
  pauseHoursAfterHuman: z.number().int().min(0).max(720).nullable(),
  businessHours: businessHoursSchema,
  dailyBudgetRuns: z.number().int().min(0).max(10_000),
  markReadOnReply: z.boolean(),
  approvedFacts: z.string().max(8000),
}).strict().refine(value => value.maxDebounceSeconds >= value.debounceSeconds, { path: ["maxDebounceSeconds"] });

export type SettingsInput = z.infer<typeof settingsSchema>;
export type AgentSettings = SettingsInput & {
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
    approvedFactsVersion: row.approvedFactsVersion,
    agentEnabled: connection.agentEnabled,
    agentAvailable: WHATSAPP_AGENT_AVAILABLE,
  };
}

/** Nombres de los campos inválidos (para marcar cada uno en la pantalla). */
export function invalidFields(error: z.ZodError): string[] {
  return [...new Set(error.issues.map(issue => String(issue.path[0] ?? "form")))];
}

/** Guarda los ajustes. Devuelve sólo los NOMBRES de los campos que cambiaron. */
export async function updateSettings(input: unknown) {
  const parsed = settingsSchema.safeParse(input);
  if (!parsed.success) throw new PanelError("invalid", invalidFields(parsed.error));
  const next = { ...parsed.data, agentName: parsed.data.agentName || null };
  const current = await readSettings();
  const changed = (Object.keys(next) as (keyof SettingsInput)[])
    .filter(key => JSON.stringify(next[key]) !== JSON.stringify(current[key]));
  if (!changed.length) return { changed, settings: current };
  const { businessHours: hours, approvedFacts, ...rest } = next;
  await db.waAgentSettings.update({
    where: { id: "platform" },
    data: {
      ...rest,
      approvedFactsEnc: approvedFacts ? encrypt(approvedFacts) : null,
      businessHours: hours as Prisma.InputJsonValue,
      ...(changed.includes("approvedFacts") ? { approvedFactsVersion: { increment: 1 } } : {}),
    },
  });
  return { changed, settings: await readSettings() };
}

/**
 * Interruptor global del agente. Encender exige WhatsApp conectado y con
 * el servicio vivo. Apagar lo hace el almacén, que además cancela lo que el
 * agente tenga en curso o en cola.
 */
export async function setAgentEnabled(enabled: boolean) {
  if (enabled && !WHATSAPP_AGENT_AVAILABLE) throw new PanelError("agent_unavailable");
  if (enabled) {
    const connection = await readConnection();
    if (deriveConnectionState(connection, new Date()) !== "open") throw new PanelError("not_connected");
  }
  await writeConnection({ agentEnabled: enabled });
  return readSettings();
}
