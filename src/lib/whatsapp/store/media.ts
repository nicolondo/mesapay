import type { Prisma, WaMessage } from "@prisma/client";
import { encrypt } from "@/lib/crypto";
import { MEDIA_MAX_BYTES, allowedMime, mediaKindOf } from "../media";
import type { MediaRef } from "../transport";
import { databaseNow } from "./clock";

type Tx = Prisma.TransactionClient;

// Se llama bajo el bloqueo del chat (recordInTransaction), después de crear
// o encontrar el mensaje: WaMedia es hija de WaMessage en el orden canónico.
// Idempotente por mensaje: una importación repetida no duplica ni reinicia
// una descarga en curso o terminada. Al volver a vincular, el historial trae
// la referencia de mensajes ya guardados sin ella y se descargan entonces.
export async function attachMedia(tx: Tx, message: Pick<WaMessage, "id" | "kind" | "revokedAt">, ref: MediaRef) {
  if (message.revokedAt || message.kind !== ref.kind) return;
  const current = await tx.waMedia.findUnique({
    where: { messageId: message.id }, select: { status: true, error: true },
  });
  // Un fallo definitivo por tipo o tamaño no cambia con otra referencia.
  if (current && (current.status !== "failed" || current.error === "too_large" || current.error === "unsupported")) return;
  const mime = allowedMime(ref.mimetype);
  const failure = !mime || mediaKindOf(mime) !== ref.kind ? "unsupported" as const
    : ref.fileLength && ref.fileLength > MEDIA_MAX_BYTES[ref.kind] ? "too_large" as const : null;
  const data = {
    status: failure ? "failed" as const : "pending" as const, error: failure,
    mime: mime ?? ref.mimetype.split(";")[0].trim().toLowerCase().slice(0, 64),
    ptt: ref.kind === "audio" && !!ref.ptt,
    bytes: ref.fileLength ?? null,
    durationSeconds: ref.kind === "audio" ? ref.seconds ?? null : null,
    refEnc: failure ? null : encrypt(JSON.stringify(ref)),
    dataEnc: null, attempts: 0, reuploaded: false, claimedAt: null,
    nextAttemptAt: await databaseNow(tx),
  };
  if (current) await tx.waMedia.update({ where: { messageId: message.id }, data });
  else await tx.waMedia.create({ data: { messageId: message.id, ...data } });
}
