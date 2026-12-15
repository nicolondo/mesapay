import type { WaChat, WaEscalationCode, WaPauseReason } from "@prisma/client";
import { tryDecrypt } from "@/lib/crypto";
import { ownerText } from "../ownerText";
import { transitionChat } from "../store/chats";
import { enqueue } from "../store/outbox";

/**
 * Punto único del panel para los campos del almacén que más cambian
 * (motivos de pausa y escalado, salida de «no contactar», conflicto de
 * idempotencia). El resto del panel usa estas funciones.
 */

export type PauseCode = WaPauseReason;
export type EscalationCode = WaEscalationCode;

type ReasonFields = Pick<WaChat, "pausedReason" | "escalationCode" | "escalationNoteEnc">;

/**
 * Notas de escalado que escribe el propio agente (agent/run.ts), no el
 * modelo: códigos en crudo o textos de ownerText en el idioma del worker.
 * El panel las muestra con su texto del catálogo, en el idioma del dueño.
 */
export const SYSTEM_ESCALATIONS = ["stale_inbound", "reply_limit", "invalid_response", "failed_reply"] as const;
export type SystemEscalation = (typeof SYSTEM_ESCALATIONS)[number];

export function systemEscalation(note: string | null): SystemEscalation | null {
  if (!note) return null;
  if (note === "reply_limit") return "reply_limit";
  if (note === "invalid_or_incomplete_response") return "invalid_response";
  if (note === ownerText("staleInbound")) return "stale_inbound";
  if (note === ownerText("failedReply")) return "failed_reply";
  return null;
}

/**
 * Motivos para mostrar. La nota de escalado se descifra sólo aquí; si es del
 * sistema se devuelve como código (lista y detalle) y nunca como texto.
 */
export function chatReasons(chat: ReasonFields, withNote: boolean) {
  const note = chat.escalationNoteEnc ? tryDecrypt(chat.escalationNoteEnc) : null;
  const system = systemEscalation(note);
  return {
    pauseCode: chat.pausedReason,
    escalationCode: chat.escalationCode,
    escalationReason: system,
    escalationNote: withNote && !system ? note : null,
  };
}

export const reasonSelect = { pausedReason: true, escalationCode: true, escalationNoteEnc: true } as const;

/** Reanudar: sale de pausa o escalado. Nunca de «no contactar». */
export function resumeTransition(chatId: string, version: number) {
  return transitionChat(chatId, version, {
    agentState: "idle", pausedAt: null, pausedReason: null, escalatedAt: null, escalationCode: null, escalationNote: null,
  });
}

/**
 * «Permitir contactar de nuevo»: acción explícita y distinta de reanudar.
 * El agente queda APAGADO y sin nada programado: el dueño elige el modo.
 */
export function allowContactTransition(chatId: string, version: number) {
  return transitionChat(chatId, version, {
    agentState: "idle", optedOutAt: null, agentMode: "off", pendingSince: null, replyDueAt: null, nextFollowUpAt: null,
  });
}

/** Encola un envío del dueño; la misma clave con otro texto es un conflicto visible. */
export async function enqueueOwnerText(chatId: string, idempotencyKey: string, text: string) {
  const { conflict, ...row } = await enqueue({ chatId, idempotencyKey, author: "owner_panel", text });
  return { row, conflict };
}
