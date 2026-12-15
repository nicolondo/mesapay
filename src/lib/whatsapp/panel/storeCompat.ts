import type { WaChat, WaEscalationCode, WaPauseReason } from "@prisma/client";
import { tryDecrypt } from "@/lib/crypto";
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
 * Motivos para mostrar. El motivo va siempre como código (también los que
 * pone el propio agente: turno vencido, límite de respuestas…) y el panel lo
 * traduce. La nota sólo existe cuando la escribió el modelo; se descifra
 * aquí y se muestra tal cual.
 */
export function chatReasons(chat: ReasonFields, withNote: boolean) {
  return {
    pauseCode: chat.pausedReason,
    escalationCode: chat.escalationCode,
    escalationNote: withNote ? tryDecrypt(chat.escalationNoteEnc) : null,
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
