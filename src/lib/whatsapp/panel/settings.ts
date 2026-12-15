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

export const businessHoursSchema = z.object({
  days: z.array(z.number().int().min(0).max(6)).min(1).max(7)
    .refine(days => new Set(days).size === days.length),
  from: time,
  to: time,
}).refine(hours => hours.from !== hours.to);

export const settingsSchema = z.object({
  approvedFacts: z.string().max(8000),
  debounceSeconds: z.number().int().min(5).max(120),
  maxDebounceSeconds: z.number().int().min(5).max(600),
  pauseHoursAfterHuman: z.number().int().min(1).max(720).nullable(),
  businessHours: businessHoursSchema.nullable(),
  followUpDays: z.array(z.number().int().min(1).max(365)).max(5)
    .refine(days => days.every((day, i) => i === 0 || day > days[i - 1])),
  dailyBudgetRuns: z.number().int().min(0).max(10_000),
  followUpNeedsApproval: z.boolean(),
  agentEnabled: z.boolean(),
}).strict().refine(value => value.maxDebounceSeconds >= value.debounceSeconds, { path: ["maxDebounceSeconds"] });

export type AgentSettings = z.infer<typeof settingsSchema> & { approvedFactsVersion: number; agentAvailable: boolean };

async function ensureSettings() {
  await db.waAgentSettings.createMany({ data: [{ id: "platform" }], skipDuplicates: true });
  return db.waAgentSettings.findUniqueOrThrow({ where: { id: "platform" } });
}

function businessHours(value: unknown) {
  const parsed = businessHoursSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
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

/** Guarda los ajustes. Devuelve sólo los NOMBRES de los campos que cambiaron. */
export async function updateSettings(input: unknown) {
  const parsed = settingsSchema.safeParse(input);
  if (!parsed.success) throw new PanelError("invalid");
  const next = parsed.data;
  if (next.agentEnabled && !WHATSAPP_AGENT_AVAILABLE) throw new PanelError("agent_unavailable");
  const current = await readSettings();
  const changed = (Object.keys(next) as (keyof typeof next)[])
    .filter(key => JSON.stringify(next[key]) !== JSON.stringify(current[key]));
  if (!changed.length) return { changed, settings: current };
  const { agentEnabled, businessHours: hours, approvedFacts, ...rest } = next;
  await db.$transaction([
    db.waAgentSettings.update({
      where: { id: "platform" },
      data: {
        ...rest,
        approvedFactsEnc: approvedFacts ? encrypt(approvedFacts) : null,
        businessHours: hours === null ? Prisma.DbNull : hours,
        ...(changed.includes("approvedFacts") ? { approvedFactsVersion: { increment: 1 } } : {}),
      },
    }),
    db.waConnection.update({ where: { id: "platform" }, data: { agentEnabled } }),
  ]);
  return { changed, settings: await readSettings() };
}
