import { ENCRYPTED_BYTES_OVERHEAD, decryptBytes } from "@/lib/crypto";
import { db } from "@/lib/db";
import { MEDIA_MAX_BYTES, allowedMime, mediaKindOf, type MediaMime } from "../media";
import { PanelError } from "./errors";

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
