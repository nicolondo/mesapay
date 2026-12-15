import { databaseNow } from "@/lib/whatsapp/store/clock";
import { setTimeout as wait } from "node:timers/promises";
import { db } from "@/lib/db";
import { decrypt } from "@/lib/crypto";
import { activeConnection, lockActiveLease } from "@/lib/whatsapp/store/connection";
import { recordMessage } from "@/lib/whatsapp/store/messages";
import { claimNext, markFailed, markUncertain } from "@/lib/whatsapp/store/outbox";
import type { Transport } from "@/lib/whatsapp/transport";

export async function recoverSending(epoch: number) {
  await db.$transaction(async tx => {
    if (!await lockActiveLease(tx, epoch)) throw new Error("WA_LEASE_LOST");
    await tx.$executeRaw`
      UPDATE "WaOutbox" o SET status = 'sent', "sentAt" = m."sentAt", "lastError" = NULL
        FROM "WaMessage" m
       WHERE o.status = 'sending' AND m."fromMe" AND m."chatId" = o."chatId"
         AND m."waMessageId" = o."waMessageId"`;
    await tx.waOutbox.updateMany({
      where: { status: "sending", socketWriteAt: null }, data: { status: "queued", leaseEpoch: null },
    });
    await tx.waOutbox.updateMany({
      where: { status: "sending" }, data: { status: "uncertain", lastError: "missing_ack" },
    });
  });
}

// El id de transporte es único. Un acuse tardío sirve también tras un reinicio.
// recordMessage confirma la cola y crea el mensaje en la misma transacción.
export async function acknowledge(waMessageId: string, epoch: number) {
  const row = await db.waOutbox.findUnique({ where: { waMessageId } });
  if (!row?.textEnc || !row.attempts || !["sending", "uncertain"].includes(row.status)) return;
  await recordMessage({
    chatId: row.chatId, waMessageId, fromMe: true, sentAt: await databaseNow(), source: "live",
    text: decrypt(row.textEnc), author: row.author,
  }, { epoch });
}

async function requeueUnwritten(row: { id: string; attempts: number; leaseEpoch: number }) {
  await db.waOutbox.updateMany({
    where: { id: row.id, attempts: row.attempts, leaseEpoch: row.leaseEpoch, status: "sending", socketWriteAt: null },
    data: { status: "queued", leaseEpoch: null },
  });
}

export async function rejected(waMessageId: string, code: 463 | 479, epoch: number) {
  await db.$transaction(async tx => {
    if (!await lockActiveLease(tx, epoch)) return;
    await tx.waOutbox.updateMany({
      where: { waMessageId, status: { in: ["sending", "uncertain"] } },
      data: { status: "failed", lastError: code === 463 ? "server_463" : "server_479" },
    });
  });
}

export function typingMs(text: string) {
  return Math.min(6000, 600 + Array.from(text).length * 35);
}

export async function sendNext(
  epoch: number, socket: Transport, signal: AbortSignal,
  delay = (ms: number) => wait(ms, undefined, { signal }),
) {
  const row = await claimNext(epoch);
  if (!row) return;
  let attempted = false;
  const chat = await db.waChat.findUnique({ where: { id: row.chatId } });
  if (!chat || signal.aborted) {
    await requeueUnwritten(row);
    return;
  }
  const jid = chat.lidJid ?? chat.jid;
  try {
    if (!await activeConnection(epoch) || signal.aborted) return;
    await socket.setTyping(jid, true);
    await delay(typingMs(row.text));
    // Revalidar después de escribir: durante la espera el dueño puede excluir,
    // intervenir o desconectar, y otro proceso puede obtener el arriendo.
    const ready = await db.$transaction(async tx => {
      if (!await lockActiveLease(tx, epoch)) return false;
      const current = await tx.waConnection.findUniqueOrThrow({ where: { id: "platform" } });
      if (current.desiredState !== "connected" || current.status !== "open") return false;
      const marked = await tx.waOutbox.updateMany({
        where: {
          id: row.id, chatId: row.chatId, attempts: row.attempts, status: "sending", leaseEpoch: epoch,
          chat: { storage: "full", kind: "individual", ...(row.author === "agent" ? {
            lastHumanOutAt: chat.lastHumanOutAt, optedOutAt: null,
            agentState: { notIn: ["paused_human", "opted_out", "escalated"] },
          } : {}) },
        },
        data: { socketWriteAt: await databaseNow(tx) },
      });
      return marked.count === 1;
    });
    if (!ready || signal.aborted) {
      await requeueUnwritten(row);
      return;
    }
    attempted = true;
    await socket.sendText(jid, row.text, row.waMessageId);
    // No mantener el bucle de salida esperando el ACK. El CAS de markUncertain
    // no altera filas ya confirmadas por eco o acuse.
    const { id, attempts, leaseEpoch } = row;
    void wait(20_000, undefined, { signal, ref: false })
      .then(() => markUncertain({ id, attempts, leaseEpoch }, "ack_timeout"))
      .catch(() => { if (!signal.aborted) console.error("wa:ack_timeout_failed"); });
  } catch {
    if (attempted) await markUncertain(row, "send_interrupted");
    else if (signal.aborted) await requeueUnwritten(row);
    else await markFailed(row, "presence_failed");
  } finally {
    if (!signal.aborted && await activeConnection(epoch)) await socket.setTyping(jid, false).catch(() => {});
  }
}
