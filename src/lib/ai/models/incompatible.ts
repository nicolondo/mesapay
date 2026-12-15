import type Anthropic from "@anthropic-ai/sdk";
import type { Selections, Usage } from "./catalog";
import { scopeFor } from "./store";

/** Un 400 de petición inválida: parámetros que el modelo no admite, entre otros. */
export function isInvalidRequest(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const err = error as { status?: number; error?: { error?: unknown } };
  if (err.status !== 400) return false;
  const body = (err.error?.error ?? err.error) as { type?: string } | undefined;
  return body?.type === "invalid_request_error";
}

function providerMessage(error: unknown) {
  const err = error as { error?: { error?: { message?: unknown }; message?: unknown }; message?: unknown };
  const message = err.error?.error?.message ?? err.error?.message ?? err.message;
  return typeof message === "string" ? message.slice(0, 300) : null;
}

/**
 * Un 400 con un modelo que REEMPLAZA al preferido indica que el sucesor no
 * admite algo que este uso envía: la función queda rota hasta que alguien la
 * adapte. Se registra un evento por credencial, uso y modelo (la clave única
 * lo deduplica entre peticiones y procesos) y se avisa al administrador una
 * sola vez. Con el modelo preferido un 400 es un fallo normal de la petición
 * y no se registra. Nunca lanza: quien llama ya propaga el error original.
 */
export async function recordIncompatible(client: Anthropic, usage: Usage, model: string, error: unknown) {
  if (!isInvalidRequest(error)) return false;
  const { db } = await import("@/lib/db");
  const scope = scopeFor(client);
  const row = await db.aiModelCatalog.findUnique({ where: { scope }, select: { selections: true } });
  const selection = (row?.selections as Selections | undefined)?.[usage];
  if (!selection || selection.effective !== model || selection.preferred === model) return false;
  const dedupeKey = `incompatible:${scope}:${usage}:${model}`;
  const { count } = await db.aiModelEvent.createMany({
    data: [{
      scope, usage, preferred: selection.preferred, effective: model,
      kind: "incompatible", detail: providerMessage(error), dedupeKey,
    }],
    skipDuplicates: true,
  });
  if (!count) return false;
  console.error("ai_model_incompatible", { usage, model });
  const event = await db.aiModelEvent.findUnique({ where: { dedupeKey }, select: { id: true } });
  if (event) {
    await import("./notify").then(m => m.deliverAlerts([event.id])).catch(() => console.warn("ai_model_alert_pending"));
  }
  return true;
}
