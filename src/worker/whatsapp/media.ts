import { decrypt, encrypt, encryptBytes } from "@/lib/crypto";
import { MEDIA_MAX_BYTES, safeMediaRef } from "@/lib/whatsapp/media";
import { databaseNow } from "@/lib/whatsapp/store/clock";
import { lockActiveLease } from "@/lib/whatsapp/store/connection";
import { storeTransaction } from "@/lib/whatsapp/store/retry";
import { MediaDownloadError, type MediaRef, type Transport } from "@/lib/whatsapp/transport";
import type { WaMediaError } from "@prisma/client";

// Cola de descargas de notas de voz, audios e imágenes. Va aparte del
// tráfico de mensajes: un adjunto lento o caído nunca retrasa la recepción
// ni los envíos. Una descarga a la vez; el bucle del worker espacia cada una.

/** Intentos de descarga ante errores transitorios antes de rendirse. */
export const MEDIA_ATTEMPTS = 5;
/** Una descarga reclamada que no termina (corte del proceso) se libera tras este plazo. */
const CLAIM_MS = 5 * 60_000;

export function mediaRetryDelay(attempt: number) {
  const base = Math.min(3600_000, 30_000 * 2 ** Math.max(0, attempt - 1));
  return Math.floor(base * (0.75 + Math.random() * 0.5));
}

type Claim = { messageId: string; attempts: number; refEnc: string | null; reuploaded: boolean;
  message: { waMessageId: string; fromMe: boolean; kind: string; revokedAt: Date | null } };
type Outcome =
  | { data: Buffer }
  | { error: WaMediaError }
  | { retry: true }
  | { released: true };

async function finish(epoch: number, claim: Claim, data: Record<string, unknown>) {
  return storeTransaction(async tx => {
    if (!await lockActiveLease(tx, epoch)) throw new Error("WA_LEASE_LOST");
    // Sólo quien reclamó este intento escribe. Excluir el chat o eliminar el
    // mensaje borra la fila mientras tanto: entonces no se guarda nada.
    const { count } = await tx.waMedia.updateMany({
      where: { messageId: claim.messageId, status: "pending", attempts: claim.attempts }, data,
    });
    return count === 1;
  });
}

/** Al arrancar con un arriendo nuevo ningún otro proceso descarga: liberar lo reclamado. */
export async function recoverMedia(epoch: number) {
  await storeTransaction(async tx => {
    if (!await lockActiveLease(tx, epoch)) throw new Error("WA_LEASE_LOST");
    await tx.waMedia.updateMany({
      where: { status: "pending", claimedAt: { not: null } },
      data: { claimedAt: null, nextAttemptAt: await databaseNow(tx) },
    });
  });
}

async function claimNext(epoch: number): Promise<Claim | null> {
  return storeTransaction(async tx => {
    if (!await lockActiveLease(tx, epoch)) throw new Error("WA_LEASE_LOST");
    const [row] = await tx.$queryRaw<{ messageId: string }[]>`
      SELECT "messageId" FROM "WaMedia"
       WHERE status = 'pending' AND "nextAttemptAt" <= clock_timestamp() AT TIME ZONE 'UTC'
       ORDER BY "nextAttemptAt", "messageId" LIMIT 1 FOR UPDATE SKIP LOCKED`;
    if (!row) return null;
    const now = await databaseNow(tx);
    return tx.waMedia.update({
      where: { messageId: row.messageId },
      data: { attempts: { increment: 1 }, claimedAt: now, nextAttemptAt: new Date(+now + CLAIM_MS) },
      select: {
        messageId: true, attempts: true, refEnc: true, reuploaded: true,
        message: { select: { waMessageId: true, fromMe: true, kind: true, revokedAt: true } },
      },
    });
  });
}

function code(error: unknown) {
  return error instanceof MediaDownloadError ? error.code : "failed";
}

async function fetchMedia(epoch: number, claim: Claim, ref: MediaRef, transport: Transport, signal: AbortSignal): Promise<Outcome> {
  const options = { maxBytes: MEDIA_MAX_BYTES[ref.kind], signal };
  let first: string;
  try {
    return { data: await transport.downloadMedia(ref, options) };
  } catch (error) {
    if (signal.aborted) return { released: true };
    first = code(error);
  }
  if (first === "too_large") return { error: "too_large" };
  if (first === "failed") return { retry: true };
  // Ya no está en los servidores de WhatsApp: un único pedido de resubida al
  // teléfono. Registrarlo antes de pedirlo para no repetirlo tras un corte.
  if (claim.reuploaded) return { error: "expired" };
  if (!await finish(epoch, claim, { reuploaded: true })) return { released: true };
  let fresh: MediaRef;
  try {
    fresh = await transport.reuploadMedia({ messageId: claim.message.waMessageId, fromMe: claim.message.fromMe }, ref, signal);
  } catch {
    return signal.aborted ? { released: true } : { error: "expired" };
  }
  try {
    return { data: await transport.downloadMedia(fresh, options) };
  } catch (error) {
    if (signal.aborted) return { released: true };
    const second = code(error);
    if (second === "too_large") return { error: "too_large" };
    if (second === "gone") return { error: "expired" };
    // Guardar la ruta nueva para el próximo intento.
    await finish(epoch, claim, { refEnc: encrypt(JSON.stringify(fresh)) });
    return { retry: true };
  }
}

/** Procesa como máximo un adjunto. true si había alguno. */
export async function downloadNextMedia(epoch: number, transport: Transport, signal: AbortSignal) {
  if (signal.aborted) return false;
  const claim = await claimNext(epoch);
  if (!claim) return false;
  let ref: MediaRef | undefined;
  try {
    ref = claim.refEnc ? safeMediaRef(JSON.parse(decrypt(claim.refEnc)), claim.message.kind) : undefined;
  } catch {
    ref = undefined;
  }
  const failed = (error: WaMediaError) => finish(epoch, claim, {
    status: "failed", error, refEnc: null, claimedAt: null,
  });
  if (claim.message.revokedAt) {
    // El contacto lo eliminó para todos: no se descarga ni se conserva.
    await storeTransaction(async tx => {
      if (!await lockActiveLease(tx, epoch)) throw new Error("WA_LEASE_LOST");
      await tx.waMedia.deleteMany({ where: { messageId: claim.messageId, attempts: claim.attempts } });
    });
    return true;
  }
  if (!ref) {
    await failed("download_failed");
    return true;
  }
  const outcome = await fetchMedia(epoch, claim, ref, transport, signal);
  if ("data" in outcome) {
    await finish(epoch, claim, {
      status: "ready", error: null, dataEnc: encryptBytes(outcome.data), bytes: outcome.data.length,
      refEnc: null, claimedAt: null,
    });
  } else if ("error" in outcome) {
    await failed(outcome.error);
  } else if ("released" in outcome) {
    // Apagado del worker a mitad de descarga: no cuenta como intento.
    await finish(epoch, claim, { attempts: claim.attempts - 1, claimedAt: null, nextAttemptAt: await databaseNow() })
      .catch(() => {});
  } else if (claim.attempts >= MEDIA_ATTEMPTS) {
    await failed("download_failed");
  } else {
    await finish(epoch, claim, {
      claimedAt: null, nextAttemptAt: new Date(+await databaseNow() + mediaRetryDelay(claim.attempts)),
    });
  }
  return true;
}
