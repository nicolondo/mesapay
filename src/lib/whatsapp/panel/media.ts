import { ENCRYPTED_BYTES_OVERHEAD, decryptBytes } from "@/lib/crypto";
import { db } from "@/lib/db";
import { MEDIA_LANE, MEDIA_MAX_BYTES, allowedMime, mediaKindOf, type MediaMime } from "../media";
import { lockChat } from "../store/chats";
import { databaseNow } from "../store/clock";
import { storeTransaction } from "../store/retry";
import { PanelError, storeErrorCode } from "./errors";
import { threadMedia, type ThreadMedia } from "./thread";

/**
 * Archivo de una nota de voz, un audio o una imagen para el panel. Sólo si
 * el mensaje es de ese chat, el chat no está excluido y el mensaje no fue
 * eliminado; un mensaje eliminado pierde aquí también su archivo.
 */
export async function readMedia(chatId: string, messageId: string): Promise<{ mime: MediaMime; data: Buffer }> {
  if (!chatId || chatId.length > 64 || !messageId || messageId.length > 64) throw new PanelError("not_found");
  const message = await db.waMessage.findFirst({
    where: { id: messageId, chatId, chat: { kind: "individual", storage: "full" } },
    select: { id: true, kind: true, revokedAt: true,
      media: { select: { status: true, error: true, mime: true, bytes: true } } },
  });
  if (!message?.media) throw new PanelError("not_found");
  if (message.revokedAt) {
    await db.waMedia.deleteMany({ where: { messageId: message.id } });
    throw new PanelError("not_found");
  }
  const { media } = message;
  const mime = allowedMime(media.mime);
  if (media.error === "unsupported" || (media.status === "ready" && (!mime || mediaKindOf(mime) !== message.kind))) {
    throw new PanelError("unsupported_media");
  }
  if (media.status !== "ready" || !mime) throw new PanelError("not_found");
  // Comprobar el tamaño antes de traer y descifrar el archivo en memoria.
  const limit = MEDIA_MAX_BYTES[mediaKindOf(mime)];
  if (media.bytes !== null && media.bytes > limit) throw new PanelError("unsupported_media");
  const row = await db.waMedia.findUnique({ where: { messageId: message.id }, select: { dataEnc: true } });
  if (!row?.dataEnc || row.dataEnc.length > limit + ENCRYPTED_BYTES_OVERHEAD) throw new PanelError("not_found");
  return { mime, data: decryptBytes(row.dataEnc) };
}

/**
 * «Descargar audio/imagen» desde el hilo: lo pone al frente de la cola (tras
 * lo que llega en vivo). Idempotente: si ya está listo o pedido no cambia
 * nada. Orden canónico: el chat y después su adjunto.
 */
export async function requestMedia(chatId: string, messageId: string): Promise<ThreadMedia> {
  if (!chatId || chatId.length > 64 || !messageId || messageId.length > 64) throw new PanelError("not_found");
  return storeTransaction(async tx => {
    const chat = await lockChat(tx, chatId).catch(error => {
      if (storeErrorCode(error) === "not_found") throw new PanelError("not_found");
      throw error;
    });
    if (chat.kind !== "individual" || chat.storage !== "full") throw new PanelError("not_found");
    const message = await tx.waMessage.findFirst({
      where: { id: messageId, chatId }, select: { id: true, revokedAt: true },
    });
    if (!message || message.revokedAt) throw new PanelError("not_found");
    const media = await tx.waMedia.findUnique({
      where: { messageId },
      select: { status: true, error: true, mime: true, ptt: true, durationSeconds: true, lane: true, refEnc: true, claimedAt: true },
    });
    if (!media) throw new PanelError("media_unavailable");
    if (media.status === "ready" || (media.status === "pending" && media.lane !== MEDIA_LANE.history)) return threadMedia(media);
    if (media.status === "pending" && media.claimedAt) return threadMedia(media);
    if (!media.refEnc || (media.status !== "pending" && media.status !== "on_demand")) throw new PanelError("media_unavailable");
    const now = await databaseNow(tx);
    const updated = await tx.waMedia.update({
      where: { messageId },
      data: media.status === "pending"
        ? { lane: MEDIA_LANE.requested, requestedAt: now, nextAttemptAt: now }
        : { status: "pending", error: null, lane: MEDIA_LANE.requested, requestedAt: now, nextAttemptAt: now,
          attempts: 0, claimedAt: null },
      select: { status: true, error: true, mime: true, ptt: true, durationSeconds: true },
    });
    return threadMedia(updated);
  });
}
