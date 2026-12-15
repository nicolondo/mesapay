import type { WaAuthor, WaDeliveryStatus, WaMediaError, WaMediaStatus, WaMessageKind, WaMessageSource, WaOutboxError, WaOutboxStatus } from "@prisma/client";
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
  /** Sólo notas de voz, audios e imágenes que no fueron eliminados. */
  media?: ThreadMedia;
};

/**
 * legacy: importado antes de guardar adjuntos (sin referencia de descarga).
 * on_demand: se puede pedir desde el hilo (old: historial de más de 30 días o
 * sobre el techo; expired: WhatsApp ya no lo sirve y hay que pedírselo al
 * teléfono; retry_later: se alcanzó el tope de pedidos por hora).
 * El archivo se pide aparte a la ruta de medios, nunca va en esta respuesta.
 */
export type ThreadMedia =
  | { state: "pending" }
  | { state: "ready"; mime: string; ptt: boolean; durationSeconds: number | null }
  | { state: "on_demand"; reason: "old" | "expired" | "retry_later" }
  | { state: "unavailable"; reason: "expired" | "too_large" | "unsupported" | "download_failed" | "unlinked" | "legacy" };

export function threadMedia(row: { status: WaMediaStatus; error: WaMediaError | null; mime: string; ptt: boolean; durationSeconds: number | null }): ThreadMedia {
  if (row.status === "ready") return { state: "ready", mime: row.mime, ptt: row.ptt, durationSeconds: row.durationSeconds };
  if (row.status === "pending") return { state: "pending" };
  if (row.status === "on_demand") return { state: "on_demand", reason: row.error === "expired" || row.error === "retry_later" ? row.error : "old" };
  const reason = row.error === "retry_later" || !row.error ? "download_failed" : row.error;
  return { state: "unavailable", reason };
}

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
  const media = await mediaSummaries(rows.filter(row => !row.revokedAt && (row.kind === "audio" || row.kind === "image")).map(row => row.id));
  const messages: ThreadMessage[] = rows.map(row => ({
    id: row.id, author: row.author, kind: row.revokedAt ? "other" : row.kind, text: row.revokedAt ? null : row.text,
    sentAt: row.sentAt.toISOString(), source: row.source, status: row.status, revoked: row.revokedAt !== null,
    ...(!row.revokedAt && (row.kind === "audio" || row.kind === "image")
      ? { media: media.get(row.id) ?? { state: "unavailable", reason: "legacy" } } : {}),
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

// Columnas explícitas: el archivo cifrado nunca se carga en un listado.
async function mediaSummaries(ids: string[]) {
  const rows = ids.length ? await db.waMedia.findMany({
    where: { messageId: { in: ids } },
    select: { messageId: true, status: true, error: true, mime: true, ptt: true, durationSeconds: true },
  }) : [];
  return new Map(rows.map((row): [string, ThreadMedia] => [row.messageId, threadMedia(row)]));
}
