import type { WaChat } from "@prisma/client";
import { tryDecrypt } from "@/lib/crypto";
import { transitionChat } from "../store/chats";
import { enqueue } from "../store/outbox";

/**
 * ÚNICO punto del panel que conoce campos del almacén que la revisión de T1
 * está cambiando (motivos de pausa y escalado, salida de «no contactar» y
 * conflicto de idempotencia). Al rebasar sobre el T1 corregido sólo cambia
 * este archivo; el resto del panel usa estas funciones.
 */

export const PAUSE_CODES = ["owner_phone", "owner_panel", "manual"] as const;
export type PauseCode = (typeof PAUSE_CODES)[number] | "other";

export const ESCALATION_CODES = ["asks_human", "pricing", "complaint", "billing", "unknown_answer", "other"] as const;
export type EscalationCode = (typeof ESCALATION_CODES)[number];

type ReasonFields = Pick<WaChat, "pausedReason" | "escalationReason">;

function knownCode<T extends string>(codes: readonly T[], value: string | null, fallback: T): T | null {
  if (value === null) return null;
  return (codes as readonly string[]).includes(value) ? value as T : fallback;
}

/**
 * Motivos para mostrar. Hoy `pausedReason` puede ser un texto libre del
 * servicio: sólo se muestra si es un código conocido. `escalationReason`
 * aún no se cifra, así que NUNCA se reenvía como nota: con el T1 corregido
 * la nota sale de `escalationNoteEnc`, descifrada aquí y sólo para el dueño.
 */
export function chatReasons(chat: ReasonFields & { escalationNoteEnc?: string | null }) {
  return {
    pauseCode: knownCode<PauseCode>(PAUSE_CODES, chat.pausedReason, "other"),
    escalationCode: knownCode<EscalationCode>(ESCALATION_CODES, chat.escalationReason, "other"),
    escalationNote: chat.escalationNoteEnc ? tryDecrypt(chat.escalationNoteEnc) : null,
  };
}

export const reasonSelect = { pausedReason: true, escalationReason: true } as const;

/** Reanudar: sale de pausa o escalado. Nunca de «no contactar». */
export function resumeTransition(chatId: string, version: number) {
  return transitionChat(chatId, version, {
    agentState: "idle", pausedAt: null, pausedReason: null, escalatedAt: null, escalationReason: null,
  });
}

/** «Permitir contactar de nuevo»: acción explícita y distinta de reanudar. */
export function allowContactTransition(chatId: string, version: number) {
  return transitionChat(chatId, version, { agentState: "idle", optedOutAt: null });
}

/**
 * Encola un envío del dueño. Si la clave ya existía con OTRO texto es un
 * conflicto visible, no un éxito silencioso.
 */
export async function enqueueOwnerText(chatId: string, idempotencyKey: string, text: string) {
  const row = await enqueue({ chatId, idempotencyKey, author: "owner_panel", text });
  const stored = tryDecrypt(row.textEnc);
  // Sin texto guardado (chat excluido después) no se puede comparar: es la misma fila.
  return { row, conflict: stored !== null && stored !== text };
}
