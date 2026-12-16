import { createHash } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import type { ModelInfo } from "@anthropic-ai/sdk/resources/models";
import type { AiModelCatalog } from "@prisma/client";
import {
  candidates, covers, describeModel, override, preferredFor, selectModel, unverified, usages,
  type Model, type Selections, type Usage,
} from "./catalog";

export const REFRESH_MS = 6 * 60 * 60 * 1000;
const BACKOFF_MS = 5 * 60_000;
// Menos del 1 % del plazo más corto de WhatsApp (30 s), incluida la lectura de PostgreSQL.
export const REQUEST_WAIT_MS = 250;
// Tras un 404 de modelo la petición ya falló: esperar al catálogo cuesta
// menos que devolver el error. 5 s cubren una consulta normal de la Models
// API (bajo 1 s) con holgura y siguen siendo 1/6 del plazo del juez de
// WhatsApp (30 s) y 1/5 del cliente de la carta (25 s), los más cortos.
// La consulta misma corta a los 10 s (fetchModels): esto acota la espera.
export const RETRY_WAIT_MS = 5000;
const BUSY_POLL_MS = 200;
// El aviso de caída exige 24 h, pero la revisión diaria del cron no empieza
// siempre a la misma hora (depende de cuánto tardan las copias). Con 1 h de
// margen, dos fallos seguidos del cron avisan al segundo día y no al tercero.
const ALERT_AFTER_MS = 23 * 60 * 60 * 1000;
type Snapshot = { models: Model[]; selections: Selections; checkedAt: Date | null };
type Options = {
  force?: boolean;
  onKnown?: (model: Model) => void;
  rejected?: string[];
  save?: { usage: Usage; model: string | null };
};
const memory = new Map<string, Snapshot>();

const scopes = new WeakMap<Anthropic, { key: string; scope: string }>();
export function scopeFor(client: Anthropic) {
  if (!client.apiKey) throw new Error("missing_model_credential");
  const cached = scopes.get(client);
  if (cached?.key === client.apiKey) return cached.scope;
  const scope = createHash("sha256").update(client.apiKey).digest("hex");
  scopes.set(client, { key: client.apiKey, scope });
  return scope;
}

function snapshot(row: AiModelCatalog): Snapshot {
  const models = row.models as Model[];
  const selections = row.selections as Selections;
  if (!Array.isArray(models) || !models.every(m => typeof m?.id === "string" && Array.isArray(m.efforts)) ||
      !selections || typeof selections !== "object") throw new Error("catalog_invalid");
  return { models, selections, checkedAt: row.checkedAt };
}

// El iterador sencillo del SDK termina sin error si falta el cursor aun
// con has_more. No publicar el prefijo obtenido como un catálogo completo.
async function* completeList(list: ReturnType<Anthropic["models"]["list"]>): AsyncGenerator<ModelInfo> {
  const first = await list;
  if (typeof first.iterPages !== "function") {
    yield* first;
    return;
  }
  for await (const page of first.iterPages()) {
    if (page.has_more && !page.hasNextPage()) throw new Error("catalog_incomplete");
    yield* page.getPaginatedItems();
  }
}

export async function fetchModels(client: Anthropic, preferred: string[], rejected?: string[]) {
  const models: Model[] = [];
  const options = { timeout: 5000, maxRetries: 0, signal: AbortSignal.timeout(10_000) };
  for await (const info of completeList(client.models.list({ limit: 100 }, options))) {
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

export class InvalidPreference extends Error {}

async function notify(ids: string[]) {
  if (ids.length) {
    await import("./notify").then(m => m.deliverAlerts(ids)).catch(() => console.warn("ai_model_alert_pending"));
  }
}

function remember(row: AiModelCatalog) {
  const value = snapshot(row);
  if (memory.size >= 100) memory.clear();
  memory.set(row.scope, value);
  return value;
}

/**
 * Un reemplazo queda verificado con su primera respuesta correcta en un uso.
 * Sólo en memoria: sin reemplazo, o ya verificado, no hay nada que escribir.
 */
export function needsVerification(client: Anthropic, usage: Usage, model: string) {
  if (!client.apiKey) return false;
  const selection = memory.get(scopeFor(client))?.selections[usage];
  return !!selection && selection.effective === model && selection.preferred !== model && !selection.verified;
}

/**
 * Marca el reemplazo como verificado: una sola escritura por transición. Es
 * atómica entre procesos (jsonb_set sobre la fila vigente) y no hace nada si
 * la selección cambió mientras tanto. Al cambiar la selección, resolveUses la
 * reescribe sin `verified`: el siguiente reemplazo vuelve a empezar.
 */
export async function markVerified(client: Anthropic, usage: Usage, model: string) {
  const scope = scopeFor(client);
  const selection = memory.get(scope)?.selections[usage];
  if (!selection || selection.effective !== model || selection.verified) return 0;
  const { db } = await import("@/lib/db");
  const changed = await db.$executeRaw`
    UPDATE "AiModelCatalog"
    SET "selections" = jsonb_set("selections", ARRAY[${usage}::text, 'verified'], 'true'::jsonb), "updatedAt" = now()
    WHERE "scope" = ${scope}
      AND "selections"->${usage}::text->>'effective' = ${model}
      AND "selections"->${usage}::text->>'preferred' = ${selection.preferred}
      AND "selections"->${usage}::text->>'changedAt' = ${selection.changedAt}
      AND ("selections"->${usage}::text->>'verified') IS DISTINCT FROM 'true'`;
  selection.verified = true;
  return changed;
}

function known(value: Snapshot | undefined, usage: Usage, preferred: string) {
  const last = value?.selections[usage];
  const id = last?.preferred === preferred ? last.effective ?? preferred : preferred;
  // Si el catálogo ya no lista la familia, se conserva el último modelo
  // elegido (el reemplazo vigente), no el preferido que ya se retiró.
  return value?.models.find(m => m.id === id) ?? unverified(id);
}

// Sólo el dueño de este intento puede cerrar la incidencia. La reserva caduca
// sola si el proceso muere. No hay conexión ocupada mientras responde el proveedor.
async function failed(row: AiModelCatalog, until: Date) {
  const { db } = await import("@/lib/db");
  const failedSince = row.failedSince ?? new Date();
  const alert = !row.alertedAt && Date.now() - failedSince.getTime() >= ALERT_AFTER_MS;
  const id = await db.$transaction(async tx => {
    const result = await tx.aiModelCatalog.updateMany({
      where: { scope: row.scope, refreshingUntil: until },
      data: { refreshingUntil: null, failedSince, ...(alert && { alertedAt: new Date() }) },
    });
    if (!result.count || !alert) return;
    return (await tx.aiModelEvent.create({
      data: { scope: row.scope, usage: "catalog", preferred: "", effective: null },
    })).id;
  });
  if (id) await notify([id]);
}

export async function resolveUses(client: Anthropic, uses: Usage[], options: Options = {}): Promise<Snapshot> {
  // El evaluador de WhatsApp importa el cliente antes de aislar su base.
  const { db } = await import("@/lib/db");
  const scope = scopeFor(client);
  let row = await db.aiModelCatalog.findUnique({ where: { scope } });
  if (!row) {
    await db.aiModelCatalog.createMany({ data: [{ scope, models: [], selections: {} }], skipDuplicates: true });
    row = await db.aiModelCatalog.findUniqueOrThrow({ where: { scope } });
  }
  const previous = remember(row);
  const now = Date.now();
  const fresh = row.checkedAt && now - row.checkedAt.getTime() < REFRESH_MS;
  const rejected = options.rejected;
  // Una familia que el catálogo no lista (llave sin acceso, preferencia de
  // otra familia) se vuelve a consultar como mucho cada BACKOFF_MS: repetir
  // la consulta en cada petición no la haría aparecer.
  const recent = row.checkedAt && now - row.checkedAt.getTime() < BACKOFF_MS;
  const check = !fresh || options.force || rejected?.some(id => previous.models.some(m => m.id === id)) ||
    (!recent && uses.some(u => !covers(u, previous.selections[u]?.preferred ?? preferredFor(u), previous.models)));
  if (!check && !options.save && uses.every(u => {
    const last = previous.selections[u];
    return last && (!override(u) || override(u) === last.preferred) &&
      selectModel(u, last.preferred, previous.models, last).effective?.id === last.effective;
  })) return previous;

  const settings = new Map((await db.aiModelPreference.findMany()).map(p => [p.usage, p.model]));
  const preferred = (u: Usage) => preferredFor(u, settings.get(u));
  const use = uses[0];
  options.onKnown?.(known(previous, use, preferred(use)));
  let fetched: Model[] | undefined;
  let until: Date | undefined;
  if (check) {
    // Compare-and-set atómico, incluso entre workers distintos. Nadie espera
    // al ganador. Sólo la comprobación manual puede saltar la pausa tras error.
    const cooling = row.failedSince && row.lastAttemptAt && now - row.lastAttemptAt.getTime() < BACKOFF_MS;
    if (cooling && !options.force) throw new Error("catalog_deferred");
    if (row.refreshingUntil && +row.refreshingUntil > now) {
      if (options.save || options.force || rejected) throw new Error("catalog_busy");
      return previous;
    }
    until = new Date(now + 30_000);
    const claim = await db.aiModelCatalog.updateMany({
      where: { scope, lastAttemptAt: row.lastAttemptAt, refreshingUntil: row.refreshingUntil, checkedAt: row.checkedAt },
      data: { lastAttemptAt: new Date(now), refreshingUntil: until },
    });
    if (!claim.count) {
      if (options.save || options.force || rejected) throw new Error("catalog_busy");
      return previous;
    }
    try {
      const list = await fetchModels(client, usages.map(preferred), rejected);
      // Una lista vacía no es un catálogo. Una lista completa sin alguna
      // familia sí lo es: esos usos quedan sin confirmar y conservan su
      // modelo preferido (selectModel no reemplaza sin confirmación), sin
      // contar como caída ni disparar el aviso de 24 h.
      if (!list.length) throw new Error("catalog_incomplete");
      fetched = list;
    } catch (error) {
      console.error("ai_model_catalog_check_failed");
      await failed(row, until);
      throw error;
    }
  }

  const events: string[] = [];
  const result = await db.$transaction(async tx => {
    // Publicar la lista y los avisos juntos, sin red en la transacción.
    await tx.$queryRaw`SELECT "scope" FROM "AiModelCatalog" WHERE "scope" = ${scope} FOR UPDATE`;
    const current = await tx.aiModelCatalog.findUniqueOrThrow({ where: { scope } });
    if (until && current.refreshingUntil?.getTime() !== +until) throw new Error("catalog_superseded");
    const { models: stored, selections } = snapshot(current);
    const models = fetched ?? stored;
    settings.clear();
    for (const p of await tx.aiModelPreference.findMany()) settings.set(p.usage, p.model);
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
    for (const usage of uses) {
      const id = preferred(usage);
      const last = selections[usage];
      const choice = selectModel(usage, id, models, last);
      if (!choice.confirmed) continue;
      const effective = choice.effective?.id ?? null;
      if (last?.preferred === id && last.effective === effective) continue;
      selections[usage] = { preferred: id, effective, changedAt: new Date().toISOString() };
      if (effective !== id) {
        const event = await tx.aiModelEvent.create({ data: { scope, usage, preferred: id, effective } });
        events.push(event.id);
      }
    }
    return tx.aiModelCatalog.update({
      where: { scope }, data: { selections, ...(fetched && {
        models, checkedAt: new Date(), refreshingUntil: null, failedSince: null, alertedAt: null,
      }) },
    });
  });
  const value = remember(result);
  options.onKnown?.(known(value, use, preferred(use)));
  if (options.onKnown) void notify(events);
  else await notify(events);
  return value;
}

export async function resolveModel(client: Anthropic, usage: Usage, rejected?: string[]) {
  const cached = client.apiKey ? memory.get(scopeFor(client)) : undefined;
  let fallback = known(cached, usage, preferredFor(usage, cached?.selections[usage]?.preferred));
  const deadline = Date.now() + (rejected ? RETRY_WAIT_MS : REQUEST_WAIT_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const resolve = async () => {
    for (;;) {
      try {
        return await resolveUses(client, [usage], { rejected, onKnown: model => { fallback = model; } });
      } catch (error) {
        // Tras un 404, otro proceso puede estar ya refrescando: esperar su
        // resultado (sin pasar del plazo) en vez de rendirse al instante.
        const busy = error instanceof Error && error.message === "catalog_busy";
        if (!rejected || !busy || Date.now() + BUSY_POLL_MS >= deadline) throw error;
        await new Promise(r => setTimeout(r, BUSY_POLL_MS));
      }
    }
  };
  try {
    const value = await Promise.race([
      resolve(),
      new Promise<null>(done => { timer = setTimeout(() => done(null), Math.max(0, deadline - Date.now())); }),
    ]);
    if (value) {
      const model = value.models.find(m => m.id === value.selections[usage]?.effective);
      if (model && !rejected?.includes(model.id)) return model;
    }
  } catch {
    // Incluso sin conexión a la base, el primer envío conserva el modelo conocido.
  } finally {
    clearTimeout(timer);
  }
  if (rejected) throw new Error("no_confirmed_replacement");
  return fallback;
}
