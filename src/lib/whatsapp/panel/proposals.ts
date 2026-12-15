import { encrypt, tryDecrypt } from "@/lib/crypto";
import { db } from "@/lib/db";
import { reject } from "../store/outbox";
import { MAX_TEXT } from "./actions";
import { proposalWhere } from "./chats";
import { PanelError, storeErrorCode } from "./errors";
import { lockChat } from "../store/chats";
import { storeTransaction } from "../store/retry";

export type Proposal = {
  id: string;
  chatId: string;
  chatName: string | null;
  phoneE164: string | null;
  text: string | null;
  createdAt: string;
  /** «followup»: seguimiento en soporte (por agentRun.trigger, no por el texto). */
  kind: "followup" | "reply";
  /** Sólo en seguimientos: días completos sin mensajes en el chat. */
  silenceDays: number | null;
};

const DAY = 86_400_000;

export const PROPOSAL_PAGE = 100;

/**
 * Bandeja: sólo lo que el dueño puede aprobar (ver `proposalWhere`). Una
 * propuesta en un chat «no contactar», excluido o con conflicto de
 * identidad no aparece ni se puede aprobar.
 */
export async function listProposals(limit = PROPOSAL_PAGE) {
  const [rows, total] = await Promise.all([
    db.waOutbox.findMany({
      where: proposalWhere,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: limit,
      select: {
        id: true, chatId: true, textEnc: true, createdAt: true,
        chat: { select: { pushNameEnc: true, phoneE164: true, lastMessageAt: true } },
        agentRun: { select: { trigger: true } },
      },
    }),
    db.waOutbox.count({ where: proposalWhere }),
  ]);
  const now = Date.now();
  const proposals: Proposal[] = rows.map(row => {
    const followUp = row.agentRun?.trigger === "followup";
    return {
      id: row.id, chatId: row.chatId, chatName: tryDecrypt(row.chat.pushNameEnc), phoneE164: row.chat.phoneE164,
      text: tryDecrypt(row.textEnc), createdAt: row.createdAt.toISOString(),
      kind: followUp ? "followup" : "reply",
      silenceDays: followUp && row.chat.lastMessageAt ? Math.max(0, Math.floor((now - +row.chat.lastMessageAt) / DAY)) : null,
    };
  });
  return { proposals, total };
}

async function chatOf(id: string) {
  const row = await db.waOutbox.findUnique({ where: { id }, select: { chatId: true } });
  if (!row) throw new PanelError("not_found");
  return row.chatId;
}

/**
 * Aprueba (opcionalmente con el texto editado). Orden canónico: el chat padre
 * bloqueado y, bajo ese bloqueo, la elegibilidad (incluido, sin «no
 * contactar», sin conflicto de identidad) antes de encolar. Una sola
 * aprobación gana; 404 si ya no se puede aprobar. Se repite entera ante
 * 40P01/40001.
 */
export async function approveProposal(id: string, text?: string) {
  const chatId = await chatOf(id);
  const value = text?.trim();
  if (text !== undefined && (!value || value.length > MAX_TEXT)) throw new PanelError("invalid");
  const textEnc = value === undefined ? undefined : encrypt(value);
  const approved = await storeTransaction(async tx => {
    let chat;
    try {
      chat = await lockChat(tx, chatId);
    } catch (error) {
      if (storeErrorCode(error) === "not_found") return false;
      throw error;
    }
    const eligible = chat.kind === "individual" && chat.storage === "full" && !chat.optedOutAt &&
      chat.agentState !== "opted_out" && !chat.identityConflictAt;
    if (!eligible) return false;
    // El envío pudo cambiar de chat (fusión de alias): sólo si sigue en el bloqueado.
    const { count } = await tx.waOutbox.updateMany({
      where: { id, chatId, status: "proposed", textEnc: { not: null } },
      data: textEnc === undefined ? { status: "queued" } : { status: "queued", textEnc },
    });
    return count === 1;
  });
  if (!approved) throw new PanelError("not_found");
  return { chatId, edited: value !== undefined };
}

/** Descartar siempre se permite mientras siga propuesta. */
export async function rejectProposal(id: string) {
  const chatId = await chatOf(id);
  if (!await reject(id)) throw new PanelError("not_found");
  return { chatId };
}
