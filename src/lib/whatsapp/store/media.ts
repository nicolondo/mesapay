import type { Prisma, WaMediaError, WaMessage } from "@prisma/client";
import { encrypt } from "@/lib/crypto";
import { db } from "@/lib/db";
import { MEDIA_HISTORY_DAYS, MEDIA_LANE, MEDIA_MAX_BYTES, MEDIA_STORAGE_LIMIT_BYTES, allowedMime, mediaKindOf } from "../media";
import type { MediaRef } from "../transport";
import { databaseNow } from "./clock";
import { isRetryableConflict } from "./retry";

type Tx = Prisma.TransactionClient;
const INT4 = 2_147_483_647;
const day = 86_400_000;

// Fallos que otra referencia (historial al revincular) puede resolver.
const RETRYABLE: (WaMediaError | null)[] = ["expired", "download_failed", "retry_later", "unlinked"];

// Se llama bajo el bloqueo del chat (recordInTransaction), después de crear
// o encontrar el mensaje: WaMedia es hija de WaMessage en el orden canónico.
// Idempotente por mensaje: una importación repetida no duplica ni reinicia
// una descarga en curso o terminada. Al volver a vincular, el historial trae
// la referencia de mensajes ya guardados sin ella y se descargan entonces.
//
// Ningún dato de un mensaje ajeno puede abortar la transacción del mensaje
// (ni el lote de historial): un fallo inesperado deja el medio «unsupported».
export async function attachMedia(tx: Tx, message: Pick<WaMessage, "id" | "kind" | "revokedAt" | "source" | "sentAt">, ref: MediaRef) {
  if (message.revokedAt || message.kind !== ref.kind) return;
  await tx.$executeRaw`SAVEPOINT wa_media`;
  try {
    await write(tx, message, ref);
    await tx.$executeRaw`RELEASE SAVEPOINT wa_media`;
  } catch (error) {
    if (isRetryableConflict(error)) throw error;
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT wa_media`;
    const data = { status: "failed" as const, error: "unsupported" as const, mime: "application/octet-stream",
      refEnc: null, dataEnc: null, bytes: null, durationSeconds: null, claimedAt: null };
    await tx.waMedia.upsert({
      where: { messageId: message.id }, update: data,
      create: { messageId: message.id, sentAt: message.sentAt, lane: MEDIA_LANE.history, ...data },
    });
    console.warn("wa:media_rejected");
  }
}

async function write(tx: Tx, message: Pick<WaMessage, "id" | "source" | "sentAt">, ref: MediaRef) {
  const current = await tx.waMedia.findUnique({
    where: { messageId: message.id }, select: { status: true, error: true },
  });
  // En curso, listo o con un fallo que no cambia con otra referencia.
  if (current && current.status !== "on_demand" && !(current.status === "failed" && RETRYABLE.includes(current.error))) return;
  const mime = allowedMime(ref.mimetype);
  const length = typeof ref.fileLength === "number" && Number.isSafeInteger(ref.fileLength) && ref.fileLength >= 0 ? ref.fileLength : null;
  const failure = !mime || mediaKindOf(mime) !== ref.kind ? "unsupported" as const
    : length !== null && length > MEDIA_MAX_BYTES[ref.kind] ? "too_large" as const : null;
  const now = await databaseNow(tx);
  const live = message.source === "live";
  // El historial antiguo no se baja solo: queda disponible a pedido.
  const recent = +message.sentAt >= +now - MEDIA_HISTORY_DAYS * day;
  const seconds = ref.kind === "audio" && typeof ref.seconds === "number" && Number.isSafeInteger(ref.seconds) &&
    ref.seconds >= 0 && ref.seconds <= INT4 ? ref.seconds : null;
  const data = {
    status: failure ? "failed" as const : live || recent ? "pending" as const : "on_demand" as const,
    error: failure,
    mime: (mime ?? ref.mimetype.split(";")[0].trim().toLowerCase()).slice(0, 64),
    ptt: ref.kind === "audio" && !!ref.ptt,
    // Nunca un valor fuera de INT4: por encima del tope ya es too_large.
    bytes: failure || length === null ? null : length,
    durationSeconds: seconds,
    lane: live ? MEDIA_LANE.live : MEDIA_LANE.history,
    sentAt: message.sentAt,
    refEnc: failure ? null : encrypt(JSON.stringify(ref)),
    dataEnc: null, attempts: 0, reuploadedAt: null, requestedAt: null, claimedAt: null,
    nextAttemptAt: now,
  };
  if (current) await tx.waMedia.update({ where: { messageId: message.id }, data });
  else await tx.waMedia.create({ data: { messageId: message.id, ...data } });
}

/** Referencias sin descargar quedan inválidas al desvincular (con o sin worker). */
export async function failUnlinkedPendingMedia(tx: Tx) {
  await tx.waMedia.updateMany({
    where: { status: { in: ["pending", "on_demand"] } },
    data: { status: "failed", error: "unlinked", refEnc: null, claimedAt: null },
  });
}

/** Total guardado frente al techo (lo muestra Ajustes). */
export async function mediaStorage() {
  const { _sum } = await db.waMedia.aggregate({ where: { status: "ready" }, _sum: { bytes: true } });
  const usedBytes = _sum.bytes ?? 0;
  return { usedBytes, limitBytes: MEDIA_STORAGE_LIMIT_BYTES, full: usedBytes >= MEDIA_STORAGE_LIMIT_BYTES };
}
