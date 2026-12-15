import { storeTransaction } from "./retry";
import { recordInTransaction } from "./messages";
import { databaseNow } from "./clock";
import { createHash, randomBytes } from "node:crypto";
import { lockQueue } from "./locks";
import { Prisma, type WaOutbox, type WaOutboxError, type WaCancelReason } from "@prisma/client";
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

export function firstReplyDue(now: Date) {
  return new Date(Math.floor(+now + 4000 + Math.random() * 1300));
}

export function enqueue(input: Outgoing, tx?: Prisma.TransactionClient) {
  return tx ? enqueueInside(tx, input) : storeTransaction(client => enqueueInside(client, input));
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
  return storeTransaction(async tx => {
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
    const { textEnc, agentRun, ...row } = await tx.waOutbox.findUniqueOrThrow({
      where: { id: next.id }, include: { agentRun: { select: { trigger: true } } },
    });
    return { ...row, leaseEpoch, text: decrypt(textEnc!), trigger: agentRun?.trigger };
  });
}

// Un resultado tardío no puede cerrar un intento posterior, ni siquiera si
// ambos pertenecen a la misma época. Un eco confirmado también gana la carrera.
type Claim = Pick<WaOutbox, "id" | "attempts"> & { leaseEpoch: number };

async function finish({ id, leaseEpoch, attempts }: Claim, data: Prisma.WaOutboxUpdateManyMutationInput, retryMs?: number) {
  return storeTransaction(async tx => {
    if (!await lockActiveLease(tx, leaseEpoch)) return false;
    const retry = retryMs ? { notBefore: new Date(+await databaseNow(tx) + retryMs) } : {};
    const { count } = await tx.waOutbox.updateMany({
      where: { id, status: "sending", attempts, leaseEpoch }, data: { ...data, ...retry },
    });
    return count === 1;
  });
}

export function markSent(claim: Claim, sentAt?: Date) {
  return storeTransaction(async tx => {
    if (!await lockActiveLease(tx, claim.leaseEpoch)) return false;
    const row = await tx.waOutbox.findUnique({ where: { id: claim.id } });
    if (!row?.textEnc) return false;
    const { id, attempts, leaseEpoch } = claim;
    return !!await recordInTransaction(tx, { chatId: row.chatId, waMessageId: row.waMessageId,
      sentAt: sentAt ?? await databaseNow(tx), fromMe: true, source: "live" }, { claim: { id, attempts, leaseEpoch } });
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
  return storeTransaction(async tx => {
    if (!await lockActiveLease(tx, leaseEpoch)) return 0;
    const { outboxIds } = await lockQueue(tx, Prisma.sql`o.status = 'sending' AND o."leaseEpoch" < ${leaseEpoch}`);
    if (!outboxIds.length) return 0;
    const { count } = await tx.waOutbox.updateMany({
      where: { id: { in: outboxIds } },
      data: { status: "uncertain", lastError: "lease_lost" },
    });
    return count;
  });
}

export async function cancelQueuedForChat(chatId: string, cancelReason: WaCancelReason) {
  return storeTransaction(async tx => {
    const { outboxIds } = await lockQueue(tx, Prisma.sql`o."chatId" = ${chatId} AND o.status IN ('queued', 'proposed')`);
    if (!outboxIds.length) return 0;
    const { count } = await tx.waOutbox.updateMany({
      where: { id: { in: outboxIds } }, data: { status: "cancelled", cancelReason },
    });
    return count;
  });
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
