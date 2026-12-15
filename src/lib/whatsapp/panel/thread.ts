import type { WaAuthor, WaDeliveryStatus, WaMessageKind, WaMessageSource, WaOutboxError, WaOutboxStatus } from "@prisma/client";
import { tryDecrypt } from "@/lib/crypto";
import { db } from "@/lib/db";
import { readThread } from "../store/messages";
import { PanelError } from "./errors";

export const THREAD_PAGE_SIZE = 60;

export type ThreadMessage = {
  id: string;
  author: WaAuthor;
  kind: WaMessageKind;
  text: string | null;
  sentAt: string;
  source: WaMessageSource;
  status: WaDeliveryStatus;
  /** El contacto lo eliminó para todos: se muestra sin contenido. */
  revoked: boolean;
};

/** Envíos propios que todavía no tienen su mensaje confirmado en el hilo. */
export type PendingSend = {
  id: string;
  author: WaAuthor;
  text: string | null;
  status: Exclude<WaOutboxStatus, "cancelled" | "proposed" | "sent">;
  errorCode: WaOutboxError | null;
  createdAt: string;
};

// Un envío confirmado ya tiene su mensaje en el hilo correcto: el acuse se
// enlaza por el envío aunque llegue por el otro alias del contacto.
const PENDING: PendingSend["status"][] = ["queued", "sending", "failed", "uncertain"];

export async function threadPage(chatId: string, beforeId?: string) {
  const chat = await db.waChat.findFirst({ where: { id: chatId, kind: "individual" }, select: { storage: true } });
  if (!chat) throw new PanelError("not_found");
  if (chat.storage === "excluded") return { messages: [], pending: [], hasMore: false };
  if (beforeId) {
    // El cursor tiene que ser de este mismo chat.
    const anchor = await db.waMessage.findFirst({ where: { id: beforeId, chatId }, select: { id: true } });
    if (!anchor) throw new PanelError("invalid");
  }
  const rows = await readThread(chatId, THREAD_PAGE_SIZE, beforeId);
  const messages: ThreadMessage[] = rows.map(row => ({
    id: row.id, author: row.author, kind: row.revokedAt ? "other" : row.kind, text: row.revokedAt ? null : row.text,
    sentAt: row.sentAt.toISOString(), source: row.source, status: row.status, revoked: row.revokedAt !== null,
  }));
  // Lo pendiente sólo se muestra con la página más reciente.
  const pending = beforeId ? [] : await pendingSends(chatId);
  return { messages, pending, hasMore: rows.length === THREAD_PAGE_SIZE };
}

async function pendingSends(chatId: string): Promise<PendingSend[]> {
  const rows = await db.waOutbox.findMany({
    where: { chatId, status: { in: PENDING }, message: null },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 50,
    select: { id: true, author: true, textEnc: true, status: true, lastError: true, createdAt: true },
  });
  return rows.map(row => ({
    id: row.id, author: row.author, text: tryDecrypt(row.textEnc),
    status: row.status as PendingSend["status"], errorCode: row.lastError, createdAt: row.createdAt.toISOString(),
  }));
}
