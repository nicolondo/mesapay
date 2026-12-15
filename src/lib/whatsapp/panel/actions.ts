import { randomBytes } from "node:crypto";
import type { Prisma, WaAgentMode, WaChat } from "@prisma/client";
import { db } from "@/lib/db";
import { excludeChat, includeChat, lockChat, transitionChat } from "../store/chats";
import { canResume } from "./chatFilters";
import { PanelError, storeErrorCode } from "./errors";
import { allowContactTransition, enqueueOwnerText, resumeTransition } from "./storeCompat";

export const BULK_LIMIT = 500;
export const MAX_TEXT = 4096;

const optedOut = (chat: Pick<WaChat, "agentState" | "optedOutAt">) => chat.agentState === "opted_out" || chat.optedOutAt !== null;

async function findChat(chatId: string) {
  const chat = await db.waChat.findFirst({ where: { id: chatId, kind: "individual" } });
  if (!chat) throw new PanelError("not_found");
  return chat;
}

// Apagar el agente también corta lo que tuviera en curso: espera de respuesta
// y mensajes suyos sin enviar. Lo que escribió el dueño no se toca.
function offChanges(chat: Pick<WaChat, "agentState">) {
  return {
    agentMode: "off" as const, pendingSince: null, replyDueAt: null, nextFollowUpAt: null,
    ...(chat.agentState === "pending" || chat.agentState === "running" ? { agentState: "idle" as const } : {}),
  };
}

async function cancelAgentOutbox(chatIds: string[]) {
  await db.waOutbox.updateMany({
    where: { chatId: { in: chatIds }, author: "agent", status: { in: ["proposed", "queued"] } },
    data: { status: "cancelled", cancelReason: "agent_off" },
  });
}

export async function setChatMode(chatId: string, version: number, mode: WaAgentMode) {
  const chat = await findChat(chatId);
  if (chat.storage === "excluded") throw new PanelError("chat_unavailable");
  if (mode !== "off" && optedOut(chat)) throw new PanelError("opted_out");
  const ok = await transitionChat(chatId, version, mode === "off" ? offChanges(chat) : { agentMode: mode });
  if (!ok) throw new PanelError("version_conflict");
  if (mode === "off") await cancelAgentOutbox([chatId]);
  return { from: chat.agentMode, to: mode };
}

export async function resumeChat(chatId: string, version: number) {
  const chat = await findChat(chatId);
  // «No contactar» tiene su propia acción explícita: reanudar no lo levanta.
  if (optedOut(chat) || !canResume(chat)) throw new PanelError("invalid");
  if (!await resumeTransition(chatId, version)) throw new PanelError("version_conflict");
  return { from: chat.agentState };
}

/** «Permitir contactar de nuevo»: el dueño levanta un «no contactar». */
export async function allowContact(chatId: string, version: number) {
  const chat = await findChat(chatId);
  if (chat.storage === "excluded" || !optedOut(chat)) throw new PanelError("invalid");
  if (!await allowContactTransition(chatId, version)) throw new PanelError("version_conflict");
}

export async function excludeOne(chatId: string) {
  await findChat(chatId);
  await excludeChat(chatId);
}

export async function includeOne(chatId: string) {
  const chat = await findChat(chatId);
  if (chat.storage === "full") return;
  await includeChat(chatId);
}

export type BulkAction = "sales" | "support" | "off" | "exclude";

/**
 * Acción masiva. Devuelve cuántos chats cambiaron y cuántos se saltaron
 * (excluidos, «no contactar», grupos o ids que no existen). Cada cambio
 * incrementa la versión del chat, así una edición abierta en otra pestaña
 * no pisa lo que se hizo aquí.
 */
export async function bulkChats(ids: string[], action: BulkAction) {
  const unique = [...new Set(ids)];
  if (!unique.length || unique.length > BULK_LIMIT) throw new PanelError("invalid");

  if (action === "exclude") {
    const rows = await db.waChat.findMany({
      where: { id: { in: unique }, kind: "individual", storage: "full" }, select: { id: true },
    });
    for (const row of rows) await excludeChat(row.id);
    return { updated: rows.length, skipped: unique.length - rows.length };
  }

  const eligible: Prisma.WaChatWhereInput = {
    id: { in: unique }, kind: "individual", storage: "full",
    ...(action === "off" ? {} : { agentState: { not: "opted_out" }, optedOutAt: null }),
  };
  const updated = await db.$transaction(async tx => {
    const rows = await tx.waChat.findMany({ where: eligible, select: { id: true } });
    const target = rows.map(row => row.id);
    if (!target.length) return [];
    if (action === "off") {
      await tx.waChat.updateMany({
        where: { id: { in: target }, agentState: { in: ["pending", "running"] } },
        data: { agentState: "idle" },
      });
    }
    await tx.waChat.updateMany({
      where: { id: { in: target } },
      data: action === "off"
        ? { agentMode: "off", pendingSince: null, replyDueAt: null, nextFollowUpAt: null, version: { increment: 1 } }
        : { agentMode: action, version: { increment: 1 } },
    });
    return target;
  });
  if (action === "off" && updated.length) await cancelAgentOutbox(updated);
  return { updated: updated.length, skipped: unique.length - updated.length };
}

/** Envío del dueño desde el panel. Idempotente por la clave del cliente. */
export async function sendFromPanel(chatId: string, idempotencyKey: string, text: string) {
  try {
    const { row, conflict } = await enqueueOwnerText(chatId, idempotencyKey, text);
    if (conflict) throw new PanelError("key_conflict");
    return { id: row.id, status: row.status, createdAt: row.createdAt.toISOString() };
  } catch (error) {
    const code = storeErrorCode(error);
    if (code) throw new PanelError(code);
    throw error;
  }
}

/**
 * Reintento explícito de un envío fallido o incierto: el original queda
 * cancelado y se crea uno nuevo (otro id de WhatsApp) con el mismo texto.
 * Nunca se reenvía solo. Repetir la petición con la misma clave devuelve
 * el mismo reintento.
 */
export async function retrySend(chatId: string, outboxId: string, idempotencyKey: string) {
  return db.$transaction(async tx => {
    const chat = await lockChat(tx, chatId).catch(() => { throw new PanelError("not_found"); });
    if (chat.kind !== "individual" || chat.storage === "excluded") throw new PanelError("chat_unavailable");
    const existing = await tx.waOutbox.findUnique({ where: { idempotencyKey } });
    if (existing) {
      if (existing.chatId !== chatId) throw new PanelError("key_conflict");
      return { id: existing.id, status: existing.status, createdAt: existing.createdAt.toISOString() };
    }
    const original = await tx.waOutbox.findFirst({
      where: { id: outboxId, chatId, status: { in: ["failed", "uncertain"] }, textEnc: { not: null }, message: null },
    });
    if (!original) throw new PanelError("not_retryable");
    await tx.waOutbox.update({ where: { id: original.id }, data: { status: "cancelled", cancelReason: "retried_by_owner" } });
    const row = await tx.waOutbox.create({
      data: {
        chatId, idempotencyKey, author: "owner_panel", textEnc: original.textEnc,
        waMessageId: randomBytes(16).toString("hex").toUpperCase(), status: "queued",
      },
    });
    return { id: row.id, status: row.status, createdAt: row.createdAt.toISOString() };
  });
}
