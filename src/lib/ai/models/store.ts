import { createHash } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import type { AiModelCatalog } from "@prisma/client";
import {
  candidates, describeModel, override, preferredFor, selectModel, usages,
  type Model, type Selections, type Usage,
} from "./catalog";

export const REFRESH_MS = 6 * 60 * 60 * 1000;
type Snapshot = { models: Model[]; selections: Selections; checkedAt: Date };
type Options = {
  force?: boolean;
  allowStale?: boolean;
  rejected?: string[];
  save?: { usage: Usage; model: string | null };
};
const memory = new Map<string, Snapshot & { version: number }>();

export function scopeFor(client: Anthropic) {
  if (!client.apiKey) throw new Error("missing_model_credential");
  return createHash("sha256").update(client.apiKey).digest("hex");
}

function snapshot(row: AiModelCatalog): Snapshot {
  return { models: row.models as Model[], selections: row.selections as Selections, checkedAt: row.checkedAt };
}

export async function fetchModels(client: Anthropic, preferred: string[], rejected?: string[]) {
  const models: Model[] = [];
  const options = { timeout: 5000, maxRetries: 0 };
  for await (const info of client.models.list({ limit: 100 }, options)) {
    if (!rejected?.includes(info.id)) models.push(describeModel(info));
  }
  // La lista puede contener únicamente el ID fechado detrás de un alias activo.
  for (const id of new Set(preferred)) {
    if (rejected?.includes(id) || models.some(m => m.id === id) ||
        !models.some(m => m.id.startsWith(id + "-") && /^\d{8}$/.test(m.id.slice(id.length + 1)))) continue;
    try {
      const info = await client.models.retrieve(id, {}, options);
      if (!rejected?.includes(info.id)) models.push({ ...describeModel(info), id, canonical: info.id });
    } catch (error) {
      if (!(error instanceof Error && "status" in error && error.status === 404)) throw error;
    }
  }
  return models;
}

function fresh(at: Date) {
  return Date.now() - at.getTime() < REFRESH_MS;
}

export class InvalidPreference extends Error {}

/** Una sola revisión por llave entre procesos. El bloqueo se libera al confirmar
 * catálogo, preferencia y avisos juntos. Fuera de una revisión sólo se verifica
 * la versión, para no servir un modelo retirado por otro worker. */
export async function resolveUses(client: Anthropic, uses: Usage[], options: Options = {}): Promise<Snapshot> {
  // El evaluador de WhatsApp importa el cliente antes de aislar su base.
  const { db } = await import("@/lib/db");
  const scope = scopeFor(client);
  const cached = memory.get(scope);
  if (!options.save && !options.force && !options.rejected && cached && fresh(cached.checkedAt) &&
      uses.every(u => {
        const last = cached.selections[u];
        const fixed = override(u);
        if (!last || (fixed && fixed !== last.preferred)) return false;
        const current = selectModel(u, last.preferred, cached.models, last);
        return (current.effective?.id ?? null) === last.effective;
      })) {
    const row = await db.aiModelCatalog.findUnique({ where: { scope }, select: { updatedAt: true } });
    if (row?.updatedAt.getTime() === cached.version) return cached;
  }
  const events: string[] = [];
  const result = await db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"ai-models:" + scope}, 0))`;
    const row = await tx.aiModelCatalog.findUnique({ where: { scope } });
    const previous = row && snapshot(row);
    const settings = new Map((await tx.aiModelPreference.findMany()).map(p => [p.usage, p.model]));
    const preferred = (u: Usage) => preferredFor(u, settings.get(u));
    const check = !previous || !fresh(previous.checkedAt) || options.force ||
      (options.rejected && previous.models.some(m => options.rejected?.includes(m.id)));
    let models = previous?.models ?? [];
    let checkedAt = previous?.checkedAt ?? new Date(0);
    if (check) {
      try {
        models = await fetchModels(client, usages.map(preferred), options.rejected);
        checkedAt = new Date();
      } catch (error) {
        // Una interrupción de la API de catálogo no equivale a una retirada.
        if (!previous || !options.allowStale || options.rejected) throw error;
        // Conservamos la última comprobación exitosa y resolvemos también usos nuevos.
      }
    }
    if (options.save) {
      const { usage, model } = options.save;
      if (!uses.includes(usage) || override(usage)) throw new InvalidPreference();
      if (model !== null) {
        if (!candidates(usage, preferred(usage), models).some(m => m.id === model)) throw new InvalidPreference();
        await tx.aiModelPreference.upsert({ where: { usage }, create: { usage, model }, update: { model } });
        settings.set(usage, model);
      } else {
        await tx.aiModelPreference.deleteMany({ where: { usage } });
        settings.delete(usage);
      }
    }
    const selections = { ...previous?.selections };
    let changed = false;
    for (const usage of uses) {
      const id = preferred(usage);
      const last = selections[usage];
      const effective = selectModel(usage, id, models, last).effective?.id ?? null;
      if (last?.preferred === id && last.effective === effective) continue;
      changed = true;
      selections[usage] = { preferred: id, effective, changedAt: new Date().toISOString() };
      if (effective !== id) {
        const event = await tx.aiModelEvent.create({ data: { scope, usage, preferred: id, effective } });
        events.push(event.id);
      }
    }
    if (row && !changed && !check && !options.save) return row;
    const data = { models, selections, checkedAt };
    return tx.aiModelCatalog.upsert({ where: { scope }, create: { scope, ...data }, update: data });
  }, { timeout: 25_000, maxWait: 10_000 });
  const value = snapshot(result);
  if (memory.size >= 100) memory.clear();
  memory.set(scope, { ...value, version: result.updatedAt.getTime() });
  if (events.length) {
    // No mantener el candado durante el envío ni perder el mensaje si falla el correo.
    await import("./notify").then(m => m.deliverAlerts(events)).catch(() => console.warn("ai_model_alert_pending"));
  }
  return value;
}

export async function resolveModel(client: Anthropic, usage: Usage, rejected?: string[]) {
  const { models, selections } = await resolveUses(client, [usage], { rejected, allowStale: true });
  const model = models.find(m => m.id === selections[usage]?.effective);
  if (!model) throw new Error("no_compatible_model");
  return model;
}
