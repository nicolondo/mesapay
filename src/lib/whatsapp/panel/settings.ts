import { Prisma } from "@prisma/client";
import { z } from "zod";
import { encrypt, tryDecrypt } from "@/lib/crypto";
import { db } from "@/lib/db";
import { readConnection } from "../store/connection";
import { PanelError } from "./errors";

/**
 * El agente llega en la tanda 5. Hasta entonces el interruptor global se
 * muestra bloqueado y el servidor rechaza encenderlo.
 */
export const WHATSAPP_AGENT_AVAILABLE = false;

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

/** Horario de respuesta: hora de inicio y de fin en una zona horaria. */
export const businessHoursSchema = z.object({
  start: time,
  end: time,
  timeZone: z.string().max(64).refine(isTimeZone),
}).strict().refine(hours => hours.start !== hours.end, { path: ["end"] });

export type BusinessHours = z.infer<typeof businessHoursSchema>;
export const DEFAULT_BUSINESS_HOURS: BusinessHours = { start: "07:00", end: "22:00", timeZone: "America/Bogota" };

export const settingsSchema = z.object({
  approvedFacts: z.string().max(8000),
  debounceSeconds: z.number().int().min(5).max(120),
  maxDebounceSeconds: z.number().int().min(5).max(600),
  pauseHoursAfterHuman: z.number().int().min(1).max(720).nullable(),
  businessHours: businessHoursSchema,
  followUpDays: z.array(z.number().int().min(1).max(365)).max(5)
    .refine(days => days.every((day, i) => i === 0 || day > days[i - 1])),
  dailyBudgetRuns: z.number().int().min(0).max(10_000),
  followUpNeedsApproval: z.boolean(),
  agentEnabled: z.boolean(),
}).strict().refine(value => value.maxDebounceSeconds >= value.debounceSeconds, { path: ["maxDebounceSeconds"] });

export type SettingsInput = z.infer<typeof settingsSchema>;
export type AgentSettings = SettingsInput & { approvedFactsVersion: number; agentAvailable: boolean };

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
    approvedFacts: tryDecrypt(row.approvedFactsEnc) ?? "",
    approvedFactsVersion: row.approvedFactsVersion,
    debounceSeconds: row.debounceSeconds,
    maxDebounceSeconds: row.maxDebounceSeconds,
    pauseHoursAfterHuman: row.pauseHoursAfterHuman,
    businessHours: businessHours(row.businessHours),
    followUpDays: row.followUpDays,
    dailyBudgetRuns: row.dailyBudgetRuns,
    followUpNeedsApproval: row.followUpNeedsApproval,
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
  const next = parsed.data;
  if (next.agentEnabled && !WHATSAPP_AGENT_AVAILABLE) throw new PanelError("agent_unavailable");
  const current = await readSettings();
  const changed = (Object.keys(next) as (keyof SettingsInput)[])
    .filter(key => JSON.stringify(next[key]) !== JSON.stringify(current[key]));
  if (!changed.length) return { changed, settings: current };
  const { agentEnabled, businessHours: hours, approvedFacts, ...rest } = next;
  await db.$transaction([
    db.waAgentSettings.update({
      where: { id: "platform" },
      data: {
        ...rest,
        approvedFactsEnc: approvedFacts ? encrypt(approvedFacts) : null,
        businessHours: hours as Prisma.InputJsonValue,
        ...(changed.includes("approvedFacts") ? { approvedFactsVersion: { increment: 1 } } : {}),
      },
    }),
    db.waConnection.update({ where: { id: "platform" }, data: { agentEnabled } }),
  ]);
  return { changed, settings: await readSettings() };
}
