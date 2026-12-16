import type { WaFollowUpKind } from "@prisma/client";
import { encrypt, tryDecrypt } from "@/lib/crypto";
import { db } from "@/lib/db";
import { reject } from "../store/outbox";
import { MAX_TEXT } from "./actions";
import { proposalWhere } from "./chats";
import { PanelError, storeErrorCode } from "./errors";
import { lockChat } from "../store/chats";
import { storeTransaction } from "../store/retry";
import { settings } from "../agent/schedule";
import { hasSalesTrigger, salesBlocked, salesEligible } from "../agent/salesPolicy";

export type Proposal = {
  id: string;
  chatId: string;
  chatName: string | null;
  phoneE164: string | null;
  text: string | null;
  createdAt: string;
  /**
   * «followup»: seguimiento en soporte; los sales_* son contactos de venta
   * (por agentRun, no por el texto).
   */
  kind: "followup" | "reply" | WaFollowUpKind;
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
        agentRun: { select: { trigger: true, followUpKind: true } },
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
      kind: followUp ? row.agentRun?.followUpKind ?? "followup" : "reply",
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
    // Orden canónico: ajustes antes que el chat (la venta se revalida con ellos).
    await tx.$queryRaw`SELECT id FROM "WaAgentSettings" WHERE id = 'platform' FOR SHARE`;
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
    // Venta proactiva: la autorización se revalida justo antes de encolar, con
    // las mismas condiciones que el envío (outbound.ts). Si ya no vale (venta
    // apagada, modo, negativa, cliente existente o el chat cambió desde la
    // propuesta: pausa y reanudación, escalado…), se cancela en vez de aprobarla.
    const proposal = await tx.waOutbox.findFirst({ where: { id, chatId, status: "proposed" },
      select: { agentRun: { select: { trigger: true, mode: true, chatVersionAtStart: true } } } });
    if (proposal?.agentRun?.trigger === "followup" && proposal.agentRun.mode === "sales") {
      const config = await settings(tx);
      if (proposal.agentRun.chatVersionAtStart !== chat.version || !salesEligible(chat, config) || chat.agentMode !== "sales" ||
          await salesBlocked(tx, chat) || !await hasSalesTrigger(tx)) {
        await tx.waOutbox.updateMany({ where: { id, chatId, status: "proposed" }, data: { status: "cancelled", cancelReason: "superseded" } });
        return false;
      }
    }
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
