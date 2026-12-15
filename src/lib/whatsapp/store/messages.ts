import { onInbound } from "../agent/schedule";
import { databaseNow } from "./clock";
import { recordCrmActivity } from "../crm";
import type { WaMessage } from "@prisma/client";
import { decrypt, encrypt } from "@/lib/crypto";
import { db } from "@/lib/db";
import { lockChat } from "./chats";
import { lockActiveLease } from "./connection";

type IncomingMessage = Pick<WaMessage, "chatId" | "waMessageId" | "fromMe" | "sentAt" | "source">
  & Partial<Pick<WaMessage, "author" | "kind" | "mediaMime" | "quotedWaId" | "status" | "agentRunId">>
  & { text?: string | null };

// null: chat filtrado. inserted=false: repetición, no activar al agente.
export async function recordMessage(input: IncomingMessage, options: { epoch?: number; historyBatchId?: string; pauseOnOwner?: boolean } = {}) {
  const { chatId, waMessageId, fromMe, text, sentAt, ...fields } = input;
  return db.$transaction(async tx => {
    if (options.epoch !== undefined && !await lockActiveLease(tx, options.epoch)) throw new Error("WA_LEASE_LOST");
    const chat = await lockChat(tx, chatId);
    if (options.historyBatchId && !await tx.waHistoryBatch.findUnique({
      where: { id: options.historyBatchId }, select: { id: true },
    })) return null;
    if (chat.kind !== "individual" || chat.storage === "excluded") return null;

    const key = { chatId, waMessageId, fromMe };
    const existing = await tx.waMessage.findUnique({ where: { chatId_fromMe_waMessageId: key } });
    if (existing) return { inserted: false, message: existing };

    // El eco identifica un envío propio por el id fijado ANTES de enviar.
    // El teléfono puede usar el otro alias antes de que llegue el mapeo.
    // Confirmar por el id único sin inferir una identidad por la coincidencia.
    const echo = fromMe ? await tx.waOutbox.findUnique({ where: { waMessageId } }) : null;
    const linked = echo?.chatId === chatId ? echo : null;
    const author = echo?.author ?? input.author ?? (fromMe ? "owner_phone" : "contact");
    const message = await tx.waMessage.create({ data: {
      ...key, ...fields, sentAt, author, kind: fields.kind ?? "text",
      textEnc: text == null ? null : encrypt(text),
      outboxId: linked?.id, agentRunId: linked?.agentRunId ?? fields.agentRunId,
    } });
    if (echo) {
      await tx.waOutbox.updateMany({
        where: { id: echo.id, status: { in: ["sending", "uncertain", "queued", "failed"] } },
        data: { status: "sent", sentAt, lastError: null },
      });
    }

    const contact = input.source === "live" && !fromMe && author === "contact" &&
      message.kind !== "sticker" && message.kind !== "reaction";
    // El panel ya registró la intervención al encolar. Ni el ACK ni una
    // importación antigua deben invalidar otro turno en curso.
    const owner = input.source === "live" && (author === "owner_phone" || author === "owner_panel" && !echo) &&
      (!chat.lastAgentOutAt || sentAt > chat.lastAgentOutAt);
    const human = options.pauseOnOwner && owner && author === "owner_phone";
    if (human) {
      await tx.waOutbox.updateMany({
        where: { chatId, status: { in: ["queued", "proposed"] } },
        data: { status: "cancelled", cancelReason: "owner_phone" },
      });
    }
    const newer = (date: Date | null) => !date || date <= sentAt;
    await tx.waChat.update({
      where: { id: chatId },
      data: {
        ...(human && !chat.optedOutAt && chat.agentState !== "opted_out" ? {
          agentState: "paused_human", pausedAt: new Date(Math.min(+sentAt, +await databaseNow(tx))), pausedReason: "owner_phone",
          pendingSince: null, replyDueAt: null, nextFollowUpAt: null,
        } : {}),
        ...(newer(chat.lastMessageAt) ? {
          lastMessageAt: sentAt,
          lastMessagePreviewEnc: text == null ? null : encrypt(Array.from(text).slice(0, 160).join("")),
        } : {}),
        ...(!fromMe && newer(chat.lastInboundAt) ? { lastInboundAt: sentAt } : {}),
        ...(author === "agent" && newer(chat.lastAgentOutAt) ? { lastAgentOutAt: sentAt } : {}),
        ...(owner && newer(chat.lastHumanOutAt)
          ? { lastHumanOutAt: sentAt } : {}),
        ...(contact || owner ? { version: { increment: 1 } } : {}),
      },
    });
    if (input.source === "live") {
      await recordCrmActivity(tx, chat, sentAt, fromMe);
      if (contact) await onInbound(tx, chat);
    }
    return { inserted: true, message };
  });
}

export async function readThread(chatId: string, limit = 100, beforeId?: string, throughId?: string) {
  const messages = await db.waMessage.findMany({
    where: { chatId, chat: { kind: "individual", storage: "full" },
      ...(throughId ? { revokedAt: null, kind: { notIn: ["reaction", "sticker"] as WaMessage["kind"][] } } : {}) },
    orderBy: [{ sentAt: "desc" }, { id: "desc" }],
    take: limit,
    ...(throughId ? { cursor: { id: throughId } } : beforeId ? { cursor: { id: beforeId }, skip: 1 } : {}),
  });
  return messages.reverse().map(({ textEnc, ...fields }) => ({
    ...fields, text: textEnc === null ? null : decrypt(textEnc),
  }));
}
