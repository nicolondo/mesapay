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
    await markUncertain(row, "chat_or_socket_changed");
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
      return !!await tx.waOutbox.findFirst({
        where: {
          id: row.id, chatId: row.chatId, attempts: row.attempts, status: "sending", leaseEpoch: epoch,
          chat: { storage: "full", kind: "individual", ...(row.author === "agent" ? {
            lastHumanOutAt: chat.lastHumanOutAt, optedOutAt: null,
            agentState: { notIn: ["paused_human", "opted_out", "escalated"] },
          } : {}) },
        },
        select: { id: true },
      });
    });
    if (!ready || signal.aborted) {
      await markUncertain(row, "state_changed");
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
    if (attempted || signal.aborted) await markUncertain(row, "send_interrupted");
    else await markFailed(row, "presence_failed");
  } finally {
    if (!signal.aborted && await activeConnection(epoch)) await socket.setTyping(jid, false).catch(() => {});
  }
}
