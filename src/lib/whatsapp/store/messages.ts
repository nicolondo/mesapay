import type { WaMessage } from "@prisma/client";
import { decrypt, encrypt } from "@/lib/crypto";
import { db } from "@/lib/db";
import { lockChat } from "./chats";

type IncomingMessage = Pick<WaMessage, "chatId" | "waMessageId" | "fromMe" | "sentAt" | "source">
  & Partial<Pick<WaMessage, "author" | "kind" | "mediaMime" | "quotedWaId" | "status" | "agentRunId">>
  & { text?: string | null };

// null: chat filtrado. inserted=false: repetición, no activar al agente.
export async function recordMessage(input: IncomingMessage) {
  const { chatId, waMessageId, fromMe, text, sentAt, ...fields } = input;
  return db.$transaction(async tx => {
    const chat = await lockChat(tx, chatId);
    if (chat.kind !== "individual" || chat.storage === "excluded") return null;

    const key = { chatId, waMessageId, fromMe };
    const existing = await tx.waMessage.findUnique({ where: { chatId_fromMe_waMessageId: key } });
    if (existing) return { inserted: false, message: existing };

    // El eco identifica un envío propio por el id fijado ANTES de enviar.
    const echo = fromMe ? await tx.waOutbox.findFirst({ where: { chatId, waMessageId } }) : null;
    const author = echo?.author ?? input.author ?? (fromMe ? "owner_phone" : "contact");
    const message = await tx.waMessage.create({ data: {
      ...key, ...fields, sentAt, author, kind: fields.kind ?? "text",
      textEnc: text == null ? null : encrypt(text),
      outboxId: echo?.id, agentRunId: echo?.agentRunId ?? fields.agentRunId,
    } });
    if (echo) {
      await tx.waOutbox.updateMany({
        where: { id: echo.id, status: { in: ["sending", "uncertain", "queued", "failed"] } },
        data: { status: "sent", sentAt, lastError: null },
      });
    }

    const newer = (date: Date | null) => !date || date <= sentAt;
    await tx.waChat.update({
      where: { id: chatId },
      data: {
        ...(newer(chat.lastMessageAt) ? {
          lastMessageAt: sentAt,
          lastMessagePreviewEnc: text == null ? null : encrypt(Array.from(text).slice(0, 160).join("")),
        } : {}),
        ...(!fromMe && newer(chat.lastInboundAt) ? { lastInboundAt: sentAt } : {}),
        ...(author === "agent" && newer(chat.lastAgentOutAt) ? { lastAgentOutAt: sentAt } : {}),
        ...((author === "owner_phone" || author === "owner_panel") && newer(chat.lastHumanOutAt)
          ? { lastHumanOutAt: sentAt } : {}),
        ...(input.source === "live" ? { version: { increment: 1 } } : {}),
      },
    });
    return { inserted: true, message };
  });
}

export async function readThread(chatId: string, limit = 100, beforeId?: string) {
  const messages = await db.waMessage.findMany({
    where: { chatId, chat: { kind: "individual", storage: "full" } },
    orderBy: [{ sentAt: "desc" }, { id: "desc" }],
    take: limit,
    ...(beforeId ? { cursor: { id: beforeId }, skip: 1 } : {}),
  });
  return messages.reverse().map(({ textEnc, ...fields }) => ({
    ...fields, text: textEnc === null ? null : decrypt(textEnc),
  }));
}
