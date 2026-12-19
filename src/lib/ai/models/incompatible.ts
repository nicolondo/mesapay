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

/**
 * Sólo el error estructurado del proveedor (`{ type, error: { type, message } }`):
 * su tipo y su mensaje, recortados. Nunca el `message` del SDK ni el cuerpo,
 * que pueden arrastrar texto de la respuesta o de la petición.
 */
export function providerDetail(error: unknown) {
  const body = (error as { error?: { error?: { type?: unknown; message?: unknown } } } | null)?.error?.error;
  const type = typeof body?.type === "string" ? body.type.slice(0, 60) : null;
  const message = typeof body?.message === "string" ? body.message.replace(/\s+/g, " ").trim().slice(0, 240) : null;
  return type ? (message ? `${type}: ${message}` : type) : null;
}

/**
 * Un 400 con un modelo que REEMPLAZA al preferido y que aún no ha respondido
 * bien a este uso puede significar que el sucesor no admite algo que el uso
 * envía. Se registra un evento por credencial, uso, modelo y selección (la
 * clave única lo deduplica entre peticiones y procesos) y se avisa al
 * administrador una sola vez. No se registra:
 * - con el modelo preferido: un 400 es un fallo normal de la petición;
 * - si el reemplazo ya respondió bien a este uso (`verified`): entonces el
 *   400 se debe al contenido de esa petición (p. ej. un PDF dañado).
 * Nunca lanza: quien llama ya propaga el error original.
 */
export async function recordIncompatible(client: Anthropic, usage: Usage, model: string, error: unknown) {
  if (!isInvalidRequest(error)) return false;
  const { db } = await import("@/lib/db");
  const scope = scopeFor(client);
  const row = await db.aiModelCatalog.findUnique({ where: { scope }, select: { selections: true } });
  const selection = (row?.selections as Selections | undefined)?.[usage];
  if (!selection || selection.effective !== model || selection.preferred === model || selection.verified) return false;
  // La época de la selección: un reemplazo nuevo (o el mismo, elegido otra vez) puede volver a avisar.
  const dedupeKey = `incompatible:${scope}:${usage}:${model}:${selection.changedAt}`;
  // El proveedor puede reflejar texto de la conversación en error.message.
  // Para WhatsApp, el tipo ya validado basta para el registro y el aviso.
  const detail = usage === "whatsapp" || usage === "judge" || usage === "whatsappSummary"
    ? "invalid_request_error" : providerDetail(error);
  const { count } = await db.aiModelEvent.createMany({
    data: [{
      scope, usage, preferred: selection.preferred, effective: model,
      kind: "incompatible", detail, dedupeKey,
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
