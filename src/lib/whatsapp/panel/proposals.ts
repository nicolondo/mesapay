import { encrypt, tryDecrypt } from "@/lib/crypto";
import { db } from "@/lib/db";
import { reject } from "../store/outbox";
import { MAX_TEXT } from "./actions";
import { proposalWhere } from "./chats";
import { PanelError } from "./errors";

export type Proposal = {
  id: string;
  chatId: string;
  chatName: string | null;
  phoneE164: string | null;
  text: string | null;
  createdAt: string;
};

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
      select: { id: true, chatId: true, textEnc: true, createdAt: true, chat: { select: { pushNameEnc: true, phoneE164: true } } },
    }),
    db.waOutbox.count({ where: proposalWhere }),
  ]);
  const proposals: Proposal[] = rows.map(row => ({
    id: row.id, chatId: row.chatId, chatName: tryDecrypt(row.chat.pushNameEnc), phoneE164: row.chat.phoneE164,
    text: tryDecrypt(row.textEnc), createdAt: row.createdAt.toISOString(),
  }));
  return { proposals, total };
}

async function chatOf(id: string) {
  const row = await db.waOutbox.findUnique({ where: { id }, select: { chatId: true } });
  if (!row) throw new PanelError("not_found");
  return row.chatId;
}

/**
 * Aprueba (opcionalmente con el texto editado). La elegibilidad va en el
 * WHERE de la escritura: una sola aprobación gana y un opt-out o una
 * exclusión concurrentes la impiden. 404 si ya no se puede aprobar.
 */
export async function approveProposal(id: string, text?: string) {
  const chatId = await chatOf(id);
  const value = text?.trim();
  if (text !== undefined && (!value || value.length > MAX_TEXT)) throw new PanelError("invalid");
  const { count } = await db.waOutbox.updateMany({
    where: { id, ...proposalWhere },
    data: value === undefined ? { status: "queued" } : { status: "queued", textEnc: encrypt(value) },
  });
  if (count !== 1) throw new PanelError("not_found");
  return { chatId, edited: value !== undefined };
}

/** Descartar siempre se permite mientras siga propuesta. */
export async function rejectProposal(id: string) {
  const chatId = await chatOf(id);
  if (!await reject(id)) throw new PanelError("not_found");
  return { chatId };
}
