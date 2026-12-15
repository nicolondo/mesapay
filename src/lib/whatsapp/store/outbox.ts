import { recordInTransaction } from "./messages";
import { databaseNow } from "./clock";
import { createHash, randomBytes } from "node:crypto";
import type { Prisma, WaOutbox, WaOutboxError, WaCancelReason } from "@prisma/client";
import { decrypt, encrypt } from "@/lib/crypto";
import { db } from "@/lib/db";
import { lockChat } from "./chats";
import { lockActiveLease } from "./connection";

type Outgoing = Pick<WaOutbox, "chatId" | "idempotencyKey"> & {
  author: "agent" | "owner_panel";
  text: string;
  agentRunId?: string;
  notBefore?: Date;
  status?: "proposed" | "queued";
};

// Equivalente a generateMessageIDV2(undefined), Baileys 7.2.2
// lib/Utils/generics.js:135-149. El panel no necesita importar el socket ESM.
export function generateOutgoingId() {
  const data = Buffer.alloc(44);
  data.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000)));
  randomBytes(16).copy(data, 28);
  return "3EB0" + createHash("sha256").update(data).digest("hex").slice(0, 18).toUpperCase();
}

export function enqueue(input: Outgoing, tx?: Prisma.TransactionClient) {
  return tx ? enqueueInside(tx, input) : db.$transaction(client => enqueueInside(client, input));
}

async function enqueueInside(tx: Prisma.TransactionClient, { text, ...data }: Outgoing) {
  const chat = await lockChat(tx, data.chatId);
  if (chat.kind !== "individual" || chat.storage === "excluded") throw new Error("WA_CHAT_UNAVAILABLE");
  // Nunca regenerar el id al reclamar o reintentar.
  const now = await databaseNow(tx);
  const { count } = await tx.waOutbox.createMany({
    data: [{ ...data, notBefore: data.notBefore ?? now, textEnc: encrypt(text), waMessageId: generateOutgoingId() }],
    skipDuplicates: true,
  });
  const row = await tx.waOutbox.findUnique({ where: { idempotencyKey: data.idempotencyKey } });
  if (!row || row.chatId !== chat.id) throw new Error("WA_OUTBOX_KEY_CONFLICT");
  if (count && row.author === "owner_panel" && row.status === "queued") {
    await tx.waOutbox.updateMany({
      where: { chatId: chat.id, author: "agent", status: { in: ["queued", "proposed"] } },
      data: { status: "cancelled", cancelReason: "owner_panel" },
    });
    await tx.waChat.update({ where: { id: chat.id }, data: {
      version: { increment: 1 }, lastHumanOutAt: now, pendingSince: null, replyDueAt: null, nextFollowUpAt: null,
      ...(!chat.optedOutAt && chat.agentState !== "opted_out"
        ? { agentState: "paused_human", pausedReason: "owner_panel", pausedAt: now } : {}),
    } });
  }
  return { ...row, conflict: row.textEnc === null || decrypt(row.textEnc) !== text };
}

export async function claimNext(leaseEpoch: number) {
  return db.$transaction(async tx => {
    if (!await lockActiveLease(tx, leaseEpoch)) return null;
    const ready = {
      status: "queued", notBefore: { lte: await databaseNow(tx) }, textEnc: { not: null },
    } satisfies Prisma.WaOutboxWhereInput;
    const next = await tx.waOutbox.findFirst({
      where: { ...ready, chat: { kind: "individual", storage: "full" } },
      orderBy: [{ notBefore: "asc" }, { id: "asc" }],
      select: { id: true },
    });
    if (!next) return null;
    const { count } = await tx.waOutbox.updateMany({
      where: { ...ready, id: next.id },
      data: { status: "sending", leaseEpoch, attempts: { increment: 1 } },
    });
    if (!count) return null;
    const { textEnc, ...row } = await tx.waOutbox.findUniqueOrThrow({ where: { id: next.id } });
    return { ...row, leaseEpoch, text: decrypt(textEnc!) };
  });
}

// Un resultado tardío no puede cerrar un intento posterior, ni siquiera si
// ambos pertenecen a la misma época. Un eco confirmado también gana la carrera.
type Claim = Pick<WaOutbox, "id" | "attempts"> & { leaseEpoch: number };

async function finish({ id, leaseEpoch, attempts }: Claim, data: Prisma.WaOutboxUpdateManyMutationInput, retryMs?: number) {
  return db.$transaction(async tx => {
    if (!await lockActiveLease(tx, leaseEpoch)) return false;
    if (retryMs) data.notBefore = new Date((await databaseNow(tx)).getTime() + retryMs);
    const { count } = await tx.waOutbox.updateMany({
      where: { id, status: "sending", attempts, leaseEpoch }, data,
    });
    return count === 1;
  });
}

export function markSent(claim: Claim, sentAt?: Date) {
  return db.$transaction(async tx => {
    if (!await lockActiveLease(tx, claim.leaseEpoch)) return false;
    const row = await tx.waOutbox.findUnique({ where: { id: claim.id } });
    if (!row?.textEnc) return false;
    await lockChat(tx, row.chatId);
    if (!await tx.waOutbox.findFirst({ where: { id: claim.id, status: "sending",
      attempts: claim.attempts, leaseEpoch: claim.leaseEpoch }, select: { id: true } })) return false;
    return !!await recordInTransaction(tx, { chatId: row.chatId, waMessageId: row.waMessageId,
      sentAt: sentAt ?? await databaseNow(tx), fromMe: true, source: "live" });
  });
}

// Sólo para fallos inequívocos anteriores al envío. Nunca reintentar una
// entrega ambigua sin reconciliar el eco del waMessageId original.
export function markFailed(claim: Claim, errorCode: WaOutboxError, maxAttempts = 3) {
  const retry = claim.attempts < maxAttempts;
  const delay = Math.min(300_000, 1000 * 2 ** (claim.attempts - 1));
  return finish(claim, {
    status: retry ? "queued" : "failed", lastError: errorCode,
  }, retry ? delay : undefined);
}

export function markUncertain(claim: Claim, errorCode: WaOutboxError) {
  return finish(claim, { status: "uncertain", lastError: errorCode });
}

// Tras un relevo las filas en vuelo de la época anterior quedan pendientes
// de reconciliación con el eco, nunca disponibles para claimNext.
export async function markAbandonedUncertain(leaseEpoch: number) {
  return db.$transaction(async tx => {
    if (!await lockActiveLease(tx, leaseEpoch)) return 0;
    const { count } = await tx.waOutbox.updateMany({
      where: { status: "sending", leaseEpoch: { lt: leaseEpoch } },
      data: { status: "uncertain", lastError: "lease_lost" },
    });
    return count;
  });
}

export async function cancelQueuedForChat(chatId: string, cancelReason: WaCancelReason) {
  const { count } = await db.waOutbox.updateMany({
    where: { chatId, status: { in: ["queued", "proposed"] } }, data: { status: "cancelled", cancelReason },
  });
  return count;
}

export async function approve(id: string) {
  const { count } = await db.waOutbox.updateMany({
    where: { id, status: "proposed", chat: { kind: "individual", storage: "full" } },
    data: { status: "queued" },
  });
  return count === 1;
}

export async function reject(id: string) {
  const { count } = await db.waOutbox.updateMany({
    where: { id, status: "proposed" }, data: { status: "cancelled", cancelReason: "rejected" },
  });
  return count === 1;
}
