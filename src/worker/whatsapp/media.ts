import { decrypt, encrypt, encryptBytes } from "@/lib/crypto";
import {
  MEDIA_HISTORY_DAYS, MEDIA_LANE, MEDIA_MAX_BYTES, MEDIA_REUPLOADS_PER_HOUR, MEDIA_STORAGE_LIMIT_BYTES, safeMediaRef,
} from "@/lib/whatsapp/media";
import { databaseNow } from "@/lib/whatsapp/store/clock";
import { lockActiveLease } from "@/lib/whatsapp/store/connection";
import { storeTransaction } from "@/lib/whatsapp/store/retry";
import { MediaDownloadError, type MediaRef, type Transport } from "@/lib/whatsapp/transport";
import type { WaMediaError } from "@prisma/client";

// Cola de descargas de notas de voz, audios e imágenes. Va aparte del
// tráfico de mensajes: un adjunto lento o caído nunca retrasa la recepción
// ni los envíos. Una descarga a la vez. Orden: en vivo (lo más reciente
// primero), lo pedido a mano y por último el historial reciente, a menor
// ritmo. El historial de más de 30 días o por encima del techo de
// almacenamiento queda «a pedido». Sólo en vivo y a pedido se pide al
// teléfono que vuelva a subir un archivo caducado, con un tope por hora.

/** Intentos de descarga ante errores transitorios antes de rendirse. */
export const MEDIA_ATTEMPTS = 5;
/** Una descarga reclamada que no termina (corte del proceso) se libera tras este plazo. */
const CLAIM_MS = 5 * 60_000;
const day = 86_400_000;

export function mediaRetryDelay(attempt: number) {
  const base = Math.min(3600_000, 30_000 * 2 ** Math.max(0, attempt - 1));
  return Math.floor(base * (0.75 + Math.random() * 0.5));
}

type Claim = { messageId: string; attempts: number; refEnc: string | null; reuploadedAt: Date | null; lane: number;
  message: { waMessageId: string; fromMe: boolean; kind: string; revokedAt: Date | null } };
type Outcome =
  | { data: Buffer }
  | { error: WaMediaError }
  | { onDemand: WaMediaError; ref?: MediaRef }
  | { retry: true; ref?: MediaRef }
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

/**
 * Al desvincular, las referencias aún sin descargar no sirven con otra
 * sesión. Revincular la misma línea vuelve a adjuntarlas desde el historial.
 */
export async function dropPendingMedia(epoch: number) {
  await storeTransaction(async tx => {
    if (!await lockActiveLease(tx, epoch)) throw new Error("WA_LEASE_LOST");
    await tx.waMedia.updateMany({
      where: { status: { in: ["pending", "on_demand"] } },
      data: { status: "failed", error: "unlinked", refEnc: null, claimedAt: null },
    });
  });
}

async function claimNext(epoch: number, history: boolean): Promise<Claim | null> {
  return storeTransaction(async tx => {
    if (!await lockActiveLease(tx, epoch)) throw new Error("WA_LEASE_LOST");
    const now = await databaseNow(tx);
    if (history) {
      // Lo que salió de la ventana de 30 días o no cabe bajo el techo pasa a
      // «a pedido»: el dueño lo ve y lo puede descargar desde el hilo.
      const [{ used }] = await tx.$queryRaw<{ used: bigint | null }[]>`
        SELECT sum(bytes)::bigint AS used FROM "WaMedia" WHERE status = 'ready'`;
      const full = Number(used ?? 0) >= MEDIA_STORAGE_LIMIT_BYTES;
      await tx.waMedia.updateMany({
        where: { status: "pending", lane: MEDIA_LANE.history, claimedAt: null,
          ...(full ? {} : { sentAt: { lt: new Date(+now - MEDIA_HISTORY_DAYS * day) } }) },
        data: { status: "on_demand" },
      });
    }
    const [row] = await tx.$queryRaw<{ messageId: string }[]>`
      SELECT "messageId" FROM "WaMedia"
       WHERE status = 'pending' AND "nextAttemptAt" <= ${now}
         AND (lane < ${MEDIA_LANE.history} OR ${history})
       ORDER BY lane, CASE WHEN lane = ${MEDIA_LANE.requested} THEN "requestedAt" END ASC,
                "sentAt" DESC, "messageId"
       LIMIT 1 FOR UPDATE SKIP LOCKED`;
    if (!row) return null;
    return tx.waMedia.update({
      where: { messageId: row.messageId },
      data: { attempts: { increment: 1 }, claimedAt: now, nextAttemptAt: new Date(+now + CLAIM_MS) },
      select: {
        messageId: true, attempts: true, refEnc: true, reuploadedAt: true, lane: true,
        message: { select: { waMessageId: true, fromMe: true, kind: true, revokedAt: true } },
      },
    });
  });
}

function code(error: unknown) {
  return error instanceof MediaDownloadError ? error.code : "failed";
}

// Reserva una de las resubidas de la última hora para este intento.
async function reserveReupload(epoch: number, claim: Claim) {
  return storeTransaction(async tx => {
    if (!await lockActiveLease(tx, epoch)) throw new Error("WA_LEASE_LOST");
    // Serializa el recuento con otras reservas (un solo worker, por si acaso).
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(877, 1)`;
    const now = await databaseNow(tx);
    const used = await tx.waMedia.count({ where: { reuploadedAt: { gte: new Date(+now - 3600_000) } } });
    if (used >= MEDIA_REUPLOADS_PER_HOUR) return "limited" as const;
    const { count } = await tx.waMedia.updateMany({
      where: { messageId: claim.messageId, status: "pending", attempts: claim.attempts }, data: { reuploadedAt: now },
    });
    return count === 1 ? "reserved" as const : "lost" as const;
  });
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
  // Ya no está en los servidores de WhatsApp. El historial nunca pide una
  // resubida por su cuenta: queda a pedido del dueño.
  if (claim.lane === MEDIA_LANE.history) return { onDemand: "expired" };
  if (claim.reuploadedAt) return { error: "expired" };
  // Un único pedido al teléfono, registrado antes de hacerlo y con tope por hora.
  const reserved = await reserveReupload(epoch, claim);
  if (reserved === "lost") return { released: true };
  if (reserved === "limited") return { onDemand: "retry_later" };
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
    return { retry: true, ref: fresh };
  }
}

/**
 * Procesa como máximo un adjunto. history: si el historial puede tomar
 * turno (el worker lo espacia). Devuelve el carril procesado o null.
 */
export async function downloadNextMedia(epoch: number, transport: Transport, signal: AbortSignal, history = true) {
  if (signal.aborted) return null;
  const claim = await claimNext(epoch, history);
  if (!claim) return null;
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
    return claim.lane;
  }
  if (!ref) {
    await failed("download_failed");
    return claim.lane;
  }
  const outcome = await fetchMedia(epoch, claim, ref, transport, signal);
  if ("data" in outcome) {
    await finish(epoch, claim, {
      status: "ready", error: null, dataEnc: encryptBytes(outcome.data), bytes: outcome.data.length,
      refEnc: null, claimedAt: null,
    });
  } else if ("error" in outcome) {
    await failed(outcome.error);
  } else if ("onDemand" in outcome) {
    await finish(epoch, claim, { status: "on_demand", error: outcome.onDemand, claimedAt: null });
  } else if ("released" in outcome) {
    // Apagado del worker a mitad de descarga: no cuenta como intento.
    await finish(epoch, claim, { attempts: claim.attempts - 1, claimedAt: null, nextAttemptAt: await databaseNow() })
      .catch(() => {});
  } else if (claim.attempts >= MEDIA_ATTEMPTS) {
    await failed("download_failed");
  } else {
    await finish(epoch, claim, {
      claimedAt: null, nextAttemptAt: new Date(+await databaseNow() + mediaRetryDelay(claim.attempts)),
      ...(outcome.ref ? { refEnc: encrypt(JSON.stringify(outcome.ref)) } : {}),
    });
  }
  return claim.lane;
}
