import type Anthropic from "@anthropic-ai/sdk";
import type { Model, Usage } from "./catalog";
import { markVerified, needsVerification, resolveModel } from "./store";

function isModel404(error: unknown, id: string) {
  if (!error || typeof error !== "object") return false;
  const err = error as { status?: number; error?: { error?: unknown }; message?: unknown };
  if (err.status !== 404) return false;
  const body = (err.error?.error ?? err.error) as { type?: string; message?: string } | undefined;
  const message = body?.message ?? err.message;
  return body?.type === "not_found_error" && typeof message === "string" &&
    (message.includes(id) || /\bmodel\b/i.test(message));
}

/** Pendientes de registrar, para que las pruebas puedan esperarlos. */
export const incompatibleChecks = new Set<Promise<unknown>>();

/** Avisa en segundo plano si un 400 vino de un modelo de reemplazo. No retrasa
 * ni cambia el error que recibe quien llama. */
function flagIncompatible(client: Anthropic, usage: Usage, model: Model, error: unknown) {
  const status = (error as { status?: number } | null)?.status;
  if (status !== 400) return;
  const check = import("./incompatible")
    .then(m => m.recordIncompatible(client, usage, model.id, error))
    .catch(() => console.warn("ai_model_incompatible_unrecorded"))
    .finally(() => incompatibleChecks.delete(check));
  incompatibleChecks.add(check);
}

/** Primera respuesta correcta de un reemplazo: deja de ser sospechoso para este
 * uso. Sin reemplazo, o ya verificado, sólo cuesta una consulta en memoria. */
function verify(client: Anthropic, usage: Usage, model: Model) {
  // Nunca puede estropear una respuesta que ya llegó bien.
  try {
    if (!needsVerification(client, usage, model.id)) return;
  } catch {
    return;
  }
  const check = Promise.resolve()
    .then(() => markVerified(client, usage, model.id))
    .catch(() => console.warn("ai_model_verification_pending"))
    .finally(() => incompatibleChecks.delete(check));
  incompatibleChecks.add(check);
}

/** Repite exclusivamente el mensaje afectado, incluida la espera del stream.
 * Nunca vuelve a ejecutar el turno previo, sus herramientas o sus escrituras. */
export async function withModel<T>(
  client: Anthropic, usage: Usage, send: (model: Model) => Promise<T>,
): Promise<T> {
  const first = await resolveModel(client, usage);
  try {
    const result = await send(first);
    verify(client, usage, first);
    return result;
  } catch (error) {
    if (!isModel404(error, first.id)) {
      flagIncompatible(client, usage, first, error);
      throw error;
    }
    const replacement = await resolveModel(client, usage, [first.id]).catch(() => null);
    if (!replacement || replacement.id === first.id) throw error;
    try {
      const result = await send(replacement);
      verify(client, usage, replacement);
      return result;
    } catch (second) {
      if (isModel404(second, replacement.id)) {
        // Actualizar para la próxima petición, sin un tercer envío.
        await resolveModel(client, usage, [first.id, replacement.id]).catch(() => undefined);
      } else {
        flagIncompatible(client, usage, replacement, second);
      }
      throw second;
    }
  }
}
