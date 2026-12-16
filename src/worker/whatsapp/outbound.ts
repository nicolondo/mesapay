import { storeTransaction } from "@/lib/whatsapp/store/retry";
import { isConfirmation } from "@/lib/whatsapp/agent/optOut";
import { nextOpening } from "@/lib/whatsapp/agent/schedule";
import { databaseNow } from "@/lib/whatsapp/store/clock";
import { setTimeout as wait } from "node:timers/promises";
import { db } from "@/lib/db";
import { Prisma } from "@prisma/client";
import { followUpBlockedUntil, followUpDue, hasFollowUpTrigger, readyForFollowUp, salesPace } from "@/lib/whatsapp/agent/followUpPolicy";
import { hasSalesTrigger, localDayStart, nextLocalDay, nextSalesWindow, salesBlocked, salesDone, salesEligible, salesWindows } from "@/lib/whatsapp/agent/salesPolicy";
import { businessZone } from "@/lib/whatsapp/agent/businessZone";
import { recordSalesCold } from "@/lib/whatsapp/agent/followUp";
import { lockFollowUps, lockQueue } from "@/lib/whatsapp/store/locks";
import { decrypt } from "@/lib/crypto";
import { activeConnection, lockActiveLease, sessionOpen } from "@/lib/whatsapp/store/connection";
import { recordMessage } from "@/lib/whatsapp/store/messages";
import { claimNext, markFailed, markUncertain } from "@/lib/whatsapp/store/outbox";
import type { Transport } from "@/lib/whatsapp/transport";

export async function recoverSending(epoch: number) {
  await storeTransaction(async tx => {
    if (!await lockActiveLease(tx, epoch)) throw new Error("WA_LEASE_LOST");
    const { outboxIds } = await lockQueue(tx, Prisma.sql`o.status = 'sending'`);
    if (!outboxIds.length) return;
    await tx.$executeRaw`
      UPDATE "WaMessage" m SET "outboxId" = o.id, author = o.author, "agentRunId" = coalesce(o."agentRunId", m."agentRunId")
        FROM "WaOutbox" o
       WHERE o.id = ANY(${outboxIds}::text[]) AND o.status = 'sending' AND m."fromMe" AND m."chatId" = o."chatId"
         AND m."waMessageId" = o."waMessageId" AND m."outboxId" IS NULL`;
    await tx.$executeRaw`
      UPDATE "WaOutbox" o SET status = 'sent', "sentAt" = m."sentAt", "lastError" = NULL
        FROM "WaMessage" m
       WHERE o.id = ANY(${outboxIds}::text[]) AND o.status = 'sending' AND m."fromMe" AND m."chatId" = o."chatId"
         AND m."waMessageId" = o."waMessageId"`;
    await tx.$executeRaw`
      UPDATE "WaOutbox" SET status = 'queued', "leaseEpoch" = NULL, attempts = greatest(attempts - 1, 0),
        "notBefore" = (clock_timestamp() AT TIME ZONE 'UTC') + interval '2 seconds'
      WHERE id = ANY(${outboxIds}::text[]) AND status = 'sending' AND "socketWriteAt" IS NULL`;
    await tx.waOutbox.updateMany({
      where: { id: { in: outboxIds }, status: "sending" }, data: { status: "uncertain", lastError: "missing_ack" },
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
  await storeTransaction(async tx => {
    if (!await lockActiveLease(tx, row.leaseEpoch)) return;
    const now = await databaseNow(tx);
    await tx.waOutbox.updateMany({
      where: { id: row.id, attempts: row.attempts, leaseEpoch: row.leaseEpoch, status: "sending", socketWriteAt: null },
      data: { status: "queued", leaseEpoch: null, attempts: { decrement: 1 }, notBefore: new Date(+now + 2000) },
    });
  });
}

export async function rejected(waMessageId: string, code: 463 | 479, epoch: number) {
  await storeTransaction(async tx => {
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
  delay: (ms: number) => Promise<void> = ms => wait(ms, undefined, { signal }),
) {
  const row = await claimNext(epoch);
  if (!row) return;
  let readId: string | undefined;
  const followUp = row.trigger === "followup";
  const first = !!row.agentRunId && row.idempotencyKey === "run:" + row.agentRunId + ":0";
  let attempted = false;
  let typing = false;
  const chat = await db.waChat.findUnique({ where: { id: row.chatId } });
  if (!chat || signal.aborted) {
    await requeueUnwritten(row);
    return;
  }
  const jid = chat.lidJid ?? chat.jid;
  try {
    const check = (mark: boolean) => storeTransaction(async tx => {
      readId = undefined;
      if (!await lockActiveLease(tx, epoch) || signal.aborted) return false;
      const current = await tx.waConnection.findUniqueOrThrow({ where: { id: "platform" } });
      const where = { id: row.id, attempts: row.attempts, status: "sending" as const, leaseEpoch: epoch };
      if (followUp) {
        await lockFollowUps(tx);
        await tx.$queryRaw`SELECT id FROM "WaChat" WHERE id = ${row.chatId} FOR UPDATE`;
      }
      const pending = await tx.waOutbox.findFirst({ where, include: { chat: true, agentRun: true } });
      if (!pending) return false;
      const c = pending.chat;
      const cancel = async (cancelReason: "owner_phone" | "owner_panel" | "opted_out" | "manual" | "superseded") => {
        await tx.waOutbox.updateMany({ where, data: { status: "cancelled", cancelReason } });
        return false;
      };
      if (c.storage !== "full" || c.kind !== "individual" || c.id !== row.chatId) return cancel("superseded");
      if (row.author === "agent") {
        if (c.optedOutAt || c.agentState === "opted_out") {
          // Sólo el aviso fijo del mismo turno que aplicó esta baja.
          const run = pending.agentRun;
          if (!first || !c.optedOutAt || run?.finishedAt?.getTime() !== c.optedOutAt.getTime() ||
              run.chatId !== c.id || !isConfirmation(row.text) || !run.toolCallsEnc ||
              !JSON.parse(decrypt(run.toolCallsEnc)).some((t: { name: string; ok: boolean }) => t.ok && t.name === "no_contactar"))
            return cancel("opted_out");
        }
        if (c.agentState === "paused_human") return cancel(c.pausedReason ?? "manual");
        const handoff = c.agentState === "escalated" && pending.agentRun?.outcome === "escalated";
        if (!current.agentEnabled || c.agentMode === "off" || c.identityConflictAt ||
            c.agentState === "escalated" && !handoff || c.lastHumanOutAt?.getTime() !== chat.lastHumanOutAt?.getTime() ||
            (pending.agentRun && pending.agentRun.mode !== c.agentMode)) return cancel("superseded");
      }
      if (!sessionOpen(current)) return false;
      const now = await databaseNow(tx);
      const config = row.author === "agent" ? await tx.waAgentSettings.findUnique({ where: { id: "platform" } }) : null;
      if (row.author === "agent") {
        const run = pending.agentRun;
        if (mark && !followUp && first && config?.markReadOnReply !== false && !c.optedOutAt && run?.chatId === c.id &&
            (run.outcome === "replied" || run.outcome === "escalated") && run.lastInboundMessageId) {
          const message = await tx.waMessage.findUnique({
            where: { id: run.lastInboundMessageId, chatId: c.id, fromMe: false, source: "live", revokedAt: null },
            select: { waMessageId: true },
          });
          readId = message?.waMessageId;
        }
        let earliest = now;
        const sales = followUp && run?.mode === "sales";
        const zone = businessZone(config?.businessHours ?? null);
        if (followUp) {
          if (!config || !run || run.trigger !== "followup" || run.chatId !== c.id || run.chatVersionAtStart !== c.version ||
              !current.ownerUserId || !await tx.user.findUnique({ where: { id: current.ownerUserId, role: "platform_admin" }, select: { id: true } }) ||
              !(sales ? salesEligible(c, config) && run.mode === c.agentMode : readyForFollowUp(c, config.followUpDays, now)) ||
              !run.lastInboundMessageId || !await hasFollowUpTrigger(tx) ||
              ((sales || config.followUpNeedsApproval) && row.idempotencyKey.endsWith(":auto")) ||
              !await tx.waMessage.findUnique({ where: { id: run.lastInboundMessageId, chatId: c.id, revokedAt: null,
                fromMe: false, author: "contact" }, select: { id: true } })) return cancel("superseded");
          // Venta: revalidar exclusiones bajo el candado del chat justo antes de escribir.
          if (sales && (await salesBlocked(tx, c) || !await hasSalesTrigger(tx))) return cancel("superseded");
          earliest = await followUpBlockedUntil(tx, now, "send", config.businessHours, sales ? "sales" : "support",
            sales ? salesPace(config) : undefined) ?? now;
          // Un solo contacto nuestro por día hábil en el chat.
          if (sales) {
            const today = localDayStart(now, zone);
            const other = c.lastHumanOutAt && +c.lastHumanOutAt >= +today || await tx.waOutbox.findFirst({
              where: { chatId: c.id, id: { not: row.id }, socketWriteAt: { gte: today }, agentRun: { trigger: "followup" } }, select: { id: true } });
            if (other) earliest = new Date(Math.max(+earliest, +nextLocalDay(now, zone)));
          }
        }
        const next = sales ? nextSalesWindow(earliest, salesWindows(config!.salesWindows), zone) : nextOpening(earliest, config?.businessHours ?? null);
        if (+next > +now) {
          await tx.waOutbox.updateMany({ where, data: { status: "queued", notBefore: next, leaseEpoch: null, attempts: { decrement: 1 } } });
          return false;
        }
      }
      if (!mark && pending.typingAt) return true;
      const { count } = await tx.waOutbox.updateMany({ where, data: mark ? { socketWriteAt: now } : { typingAt: now } });
      if (count && mark && followUp && config) {
        // El socket puede perder el acuse. Contar ya este contacto para
        // no duplicarlo al reiniciar. El ACK ajusta la fecha si llega después.
        const run = pending.agentRun;
        if (run?.mode === "sales") {
          // La ranura siguiente la calcula el barrido; el cierre deja la nota de lead frío.
          await tx.waChat.update({ where: { id: c.id }, data: { followUpCount: { increment: 1 }, nextFollowUpAt: null } });
          if (run.followUpKind === "sales_close" && current.ownerUserId) {
            await tx.waChat.update({ where: { id: c.id }, data: { followUpCount: salesDone(config) } });
            await recordSalesCold(tx, c, current.ownerUserId, now);
          }
        } else await tx.waChat.update({ where: { id: c.id }, data: {
          followUpCount: { increment: 1 }, nextFollowUpAt: followUpDue(now, c.followUpCount + 1, config.followUpDays),
        } });
      }
      return count === 1;
    });
    if (!await check(false)) {
      await requeueUnwritten(row);
      return;
    }
    if (!row.typingAt) {
      typing = true;
      await socket.setTyping(jid, true);
      await delay(typingMs(row.text));
    }
    if (!await check(true) || signal.aborted) {
      await requeueUnwritten(row);
      return;
    }
    // Sin esperar otra ida y vuelta entre la comprobación de época y el
    // envío. Un fallo de la confirmación de lectura no impide responder.
    if (readId) void socket.markRead(jid, readId).catch(() => console.error("wa:read_failed"));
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
    if (typing && !signal.aborted && await activeConnection(epoch)) await socket.setTyping(jid, false).catch(() => {});
  }
}
