import { lockCrmPhones } from "./locks";
import { storeTransaction } from "./retry";
import { followUpDue, silenceSince } from "../agent/followUpPolicy";
import { onInbound } from "../agent/schedule";
import { databaseNow } from "./clock";
import { recordCrmActivity } from "../crm";
import type { Prisma, WaMessage } from "@prisma/client";
import { decrypt, encrypt } from "@/lib/crypto";
import { db } from "@/lib/db";
import { dropSummaries, lockChat } from "./chats";
import { lockActiveLease } from "./connection";
import { attachMedia } from "./media";
import type { MediaRef } from "../transport";

type IncomingMessage = Pick<WaMessage, "chatId" | "waMessageId" | "fromMe" | "sentAt" | "source">
  & Partial<Pick<WaMessage, "author" | "kind" | "mediaMime" | "quotedWaId" | "status" | "agentRunId">>
  & { text?: string | null; media?: MediaRef };

// null: chat filtrado. inserted=false: repetición, no activar al agente.
type RecordOptions = { epoch?: number; historyBatchId?: string; pauseOnOwner?: boolean };
export function recordMessage(input: IncomingMessage, options: RecordOptions = {}) {
  return storeTransaction(tx => recordInTransaction(tx, input, options));
}

export async function recordInTransaction(tx: Prisma.TransactionClient, input: IncomingMessage,
  options: RecordOptions & { claim?: { id: string; attempts: number; leaseEpoch: number } } = {}) {
  if (options.epoch !== undefined && !await lockActiveLease(tx, options.epoch)) throw new Error("WA_LEASE_LOST");
  const { chatId: receivedId, waMessageId, fromMe, text: receivedText, sentAt, media, ...fields } = input;
  // La fila del envío identifica el hilo y el texto originales incluso si el
  // teléfono confirma por otro alias. No inferir por ello un vínculo de JID.
  const echo = fromMe ? await tx.waOutbox.findUnique({ where: { waMessageId } }) : null;
  if (input.source === "live") await lockCrmPhones(tx, [echo?.chatId ?? receivedId]);
  const chat = await lockChat(tx, echo?.chatId ?? receivedId).catch(async error => {
    // Una fusión pudo mover el envío mientras esperábamos el bloqueo.
    if (!echo || !(error instanceof Error) || error.message !== "WA_CHAT_NOT_FOUND") throw error;
    const moved = await tx.waOutbox.findUniqueOrThrow({ where: { id: echo.id }, select: { chatId: true } });
    if (input.source === "live") await lockCrmPhones(tx, [moved.chatId]);
    return lockChat(tx, moved.chatId);
  });
  const chatId = chat.id;
  if (options.claim && !await tx.waOutbox.findFirst({
    where: { ...options.claim, chatId, status: "sending" }, select: { id: true },
  })) return null;
  const text = echo?.textEnc ? decrypt(echo.textEnc) : receivedText;
  if (options.historyBatchId && !await tx.waHistoryBatch.findUnique({
    where: { id: options.historyBatchId }, select: { id: true },
  })) return null;
  if (chat.kind !== "individual" || chat.storage === "excluded") return null;

  const key = { chatId, waMessageId, fromMe };
  const existing = await tx.waMessage.findUnique({ where: { chatId_fromMe_waMessageId: key } });
  // La unicidad se comprueba bajo el chat. Registrar CRM antes de tocar
  // la cola o el mensaje, siempre dentro del mismo commit.
  if (!existing && input.source === "live") await recordCrmActivity(tx, chat, sentAt, fromMe);
  if (echo) {
    await tx.waOutbox.updateMany({
      where: { id: echo.id, chatId, status: { in: ["sending", "uncertain", "queued", "failed"] } },
      data: { status: "sent", sentAt, lastError: null },
    });
  }
  if (existing) {
    if (media) await attachMedia(tx, existing, media);
    if (!echo) return { inserted: false, message: existing };
    const rank = ["failed", "sent", "delivered", "read"];
    const status = fields.status ?? "sent";
    const message = await tx.waMessage.update({ where: { id: existing.id }, data: {
      author: echo.author, outboxId: echo.id, agentRunId: echo.agentRunId ?? existing.agentRunId ?? fields.agentRunId,
      status: rank.indexOf(status) > rank.indexOf(existing.status) ? status : existing.status,
    } });
    return { inserted: false, message };
  }
  const author = echo?.author ?? input.author ?? (fromMe ? "owner_phone" : "contact");
  const message = await tx.waMessage.create({ data: {
    ...key, ...fields, sentAt, author, kind: fields.kind ?? "text",
    textEnc: text == null ? null : encrypt(text),
    outboxId: echo?.id, agentRunId: echo?.agentRunId ?? fields.agentRunId,
  } });
  if (media) await attachMedia(tx, message, media);
  // Un mensaje que llega por detrás del corte del resumen (historial tardío)
  // lo deja incompleto: borrarlo en esta misma transacción para rehacerlo.
  // Posterior al último mensaje conocido: seguro detrás del corte, sin consulta.
  if (chat.summaryUpToMessageId && !(chat.lastMessageAt && sentAt > chat.lastMessageAt)) {
    const cut = await tx.waMessage.findUnique({ where: { id: chat.summaryUpToMessageId }, select: { id: true, sentAt: true } });
    if (cut && (+sentAt < +cut.sentAt || +sentAt === +cut.sentAt && message.id <= cut.id)) await dropSummaries(tx, [chatId]);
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
  // Una reacción también invalida el silencio, pero no genera respuesta.
  // El historial anterior al último mensaje no reabre ciclos agotados.
  const reset = !fromMe && author === "contact" && (input.source === "live" || newer(chat.lastMessageAt));
  const reschedule = reset || newer(chat.lastMessageAt);
  if (reset && chat.lastInboundAt) {
    await tx.waOutbox.updateMany({
      where: { chatId, agentRun: { trigger: "followup" }, OR: [
        { status: { in: ["proposed", "queued"] } }, { status: "sending", socketWriteAt: null },
      ] },
      data: { status: "cancelled", cancelReason: "superseded" },
    });
  }
  const config = reschedule && chat.agentMode === "support" && !human
    ? await tx.waAgentSettings.findUnique({ where: { id: "platform" }, select: { followUpDays: true } }) : null;
  const last = newer(chat.lastMessageAt) ? sentAt : chat.lastMessageAt!;
  await tx.waChat.update({
    where: { id: chatId },
    data: {
      ...(reset ? { followUpCount: 0 } : {}),
      ...(reschedule ? { nextFollowUpAt: config && (chat.lastInboundAt || reset)
        ? followUpDue(silenceSince(chat, last), reset ? 0 : chat.followUpCount, config.followUpDays) : null } : {}),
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
  if (contact) await onInbound(tx, chat, sentAt);
  return { inserted: true, message };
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

// Una ráfaga de entrantes puede haber desplazado las respuestas fuera
// de la ventana del agente. Leer sólo mensajes enviados, nunca la cola.
export async function readPreviousReplies(chatId: string) {
  const messages = await db.waMessage.findMany({
    where: { chatId, chat: { kind: "individual", storage: "full" }, fromMe: true,
      author: { in: ["agent", "owner_phone", "owner_panel"] }, revokedAt: null,
      status: { in: ["sent", "delivered", "read"] }, kind: { notIn: ["reaction", "sticker"] } },
    select: { kind: true, textEnc: true },
    orderBy: [{ sentAt: "desc" }, { id: "desc" }], take: 3,
  });
  return messages.reverse().map(({ kind, textEnc }) => ({ kind, text: textEnc === null ? null : decrypt(textEnc) }));
}
