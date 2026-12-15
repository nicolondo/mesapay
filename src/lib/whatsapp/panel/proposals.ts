import { encrypt, tryDecrypt } from "@/lib/crypto";
import { db } from "@/lib/db";
import { approve, reject } from "../store/outbox";
import { MAX_TEXT } from "./actions";
import { PanelError } from "./errors";

export type Proposal = {
  id: string;
  chatId: string;
  chatName: string | null;
  phoneE164: string | null;
  text: string | null;
  createdAt: string;
};

const visible = { kind: "individual", storage: "full" } as const;

export async function listProposals(limit = 100): Promise<Proposal[]> {
  const rows = await db.waOutbox.findMany({
    where: { status: "proposed", chat: visible },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: limit,
    select: { id: true, chatId: true, textEnc: true, createdAt: true, chat: { select: { pushNameEnc: true, phoneE164: true } } },
  });
  return rows.map(row => ({
    id: row.id, chatId: row.chatId, chatName: tryDecrypt(row.chat.pushNameEnc), phoneE164: row.chat.phoneE164,
    text: tryDecrypt(row.textEnc), createdAt: row.createdAt.toISOString(),
  }));
}

async function chatOf(id: string) {
  const row = await db.waOutbox.findUnique({ where: { id }, select: { chatId: true } });
  if (!row) throw new PanelError("not_found");
  return row.chatId;
}

/** Aprueba (opcionalmente con el texto editado). Sólo una vez: 404 si ya se resolvió. */
export async function approveProposal(id: string, text?: string) {
  const chatId = await chatOf(id);
  if (text !== undefined) {
    const value = text.trim();
    if (!value || value.length > MAX_TEXT) throw new PanelError("invalid");
    const { count } = await db.waOutbox.updateMany({
      where: { id, status: "proposed", chat: visible },
      data: { textEnc: encrypt(value), status: "queued" },
    });
    if (count !== 1) throw new PanelError("not_found");
    return { chatId, edited: true };
  }
  if (!await approve(id)) throw new PanelError("not_found");
  return { chatId, edited: false };
}

export async function rejectProposal(id: string) {
  const chatId = await chatOf(id);
  if (!await reject(id)) throw new PanelError("not_found");
  return { chatId };
}
