import { Prisma, type WaChat } from "@prisma/client";
import { db } from "@/lib/db";
import { chatKind, normalizeJid, phoneFromJid } from "./jid";

type Tx = Prisma.TransactionClient;

// Serializa registro, encolado y exclusión con la fusión. Si el id desapareció
// durante una fusión el llamador debe volver a resolver el JID del evento.
export async function lockChat(tx: Tx, chatId: string) {
  const [chat] = await tx.$queryRaw<WaChat[]>`SELECT * FROM "WaChat" WHERE id = ${chatId} FOR UPDATE`;
  if (!chat) throw new Error("WA_CHAT_NOT_FOUND");
  return chat;
}

async function purgeContent(tx: Tx, chatId: string) {
  await tx.waMessage.deleteMany({ where: { chatId } });
  // Conservar identificadores para que un reintento tardío no vuelva a enviar.
  await tx.waOutbox.updateMany({
    where: { chatId, status: { in: ["proposed", "queued"] } },
    data: { status: "cancelled", cancelReason: "excluded" },
  });
  await tx.waOutbox.updateMany({
    where: { chatId, status: "sending" }, data: { status: "uncertain" },
  });
  await tx.waOutbox.updateMany({ where: { chatId }, data: { textEnc: null, lastError: null } });
  await tx.waAgentRun.updateMany({ where: { chatId }, data: { lastInboundMessageId: null, toolCalls: Prisma.DbNull } });
}

const excluded = {
  storage: "excluded", agentMode: "off", pendingSince: null, replyDueAt: null,
  nextFollowUpAt: null, lastMessageAt: null, lastMessagePreviewEnc: null,
  summaryEnc: null, summaryUpToMessageId: null, pausedAt: null, pausedReason: null,
  escalatedAt: null, escalationReason: null,
} as const;

export async function excludeChat(chatId: string) {
  return db.$transaction(async tx => {
    const chat = await lockChat(tx, chatId);
    await purgeContent(tx, chatId);
    return tx.waChat.update({
      where: { id: chatId },
      data: {
        ...excluded, version: { increment: 1 },
        agentState: chat.optedOutAt || chat.agentState === "opted_out" ? "opted_out" : "idle",
      },
    });
  });
}

export async function includeChat(chatId: string) {
  return db.waChat.update({
    where: { id: chatId }, data: { storage: "full", version: { increment: 1 } },
  });
}

type Transition = Partial<Pick<WaChat,
  "agentMode" | "agentState" | "pendingSince" | "replyDueAt" | "pausedAt" | "pausedReason"
  | "escalatedAt" | "escalationReason" | "nextFollowUpAt" | "followUpCount" | "optedOutAt"
  | "leadId" | "contactId"
>>;

export async function transitionChat(chatId: string, version: number, changes: Transition) {
  const { count } = await db.waChat.updateMany({
    where: { id: chatId, version, storage: "full", kind: "individual" },
    data: { ...changes, version: { increment: 1 } },
  });
  return count === 1;
}

function latest(a: Date | null, b: Date | null) {
  return a && b ? (a > b ? a : b) : a ?? b;
}

async function mergeMessages(tx: Tx, keep: string, remove: string) {
  // Duplicados entre historial y vivo: conservar el vínculo al outbox y
  // completar el texto de la otra copia si sólo una lo tenía.
  await tx.$executeRaw`
    UPDATE "WaMessage" a SET "textEnc" = b."textEnc"
      FROM "WaMessage" b
     WHERE a."chatId" IN (${keep}, ${remove}) AND b."chatId" IN (${keep}, ${remove})
       AND a."chatId" <> b."chatId" AND a."waMessageId" = b."waMessageId"
       AND a."fromMe" = b."fromMe" AND a."textEnc" IS NULL AND b."textEnc" IS NOT NULL`;
  await tx.$executeRaw`
    DELETE FROM "WaMessage" a USING "WaMessage" b
     WHERE a."chatId" IN (${keep}, ${remove}) AND b."chatId" IN (${keep}, ${remove})
       AND a."chatId" <> b."chatId" AND a."waMessageId" = b."waMessageId"
       AND a."fromMe" = b."fromMe"
       AND (b."outboxId" IS NOT NULL, b."chatId" = ${keep})
         > (a."outboxId" IS NOT NULL, a."chatId" = ${keep})`;
  await tx.waMessage.updateMany({ where: { chatId: remove }, data: { chatId: keep } });

  // El eco pudo llegar por el otro alias antes de conocer la equivalencia.
  // Al descubrirlo aquí, tampoco se debe volver a enviar ese mensaje.
  await tx.$executeRaw`
    UPDATE "WaMessage" m SET "outboxId" = o.id, author = o.author, "agentRunId" = o."agentRunId"
      FROM "WaOutbox" o
     WHERE m."chatId" = ${keep} AND o."chatId" = m."chatId" AND m."fromMe"
       AND m."waMessageId" = o."waMessageId" AND m."outboxId" IS NULL`;
  await tx.$executeRaw`
    UPDATE "WaOutbox" o SET status = 'sent', "sentAt" = m."sentAt", "lastError" = NULL
      FROM "WaMessage" m
     WHERE o."chatId" = ${keep} AND m."outboxId" = o.id
       AND o.status IN ('sending', 'uncertain', 'queued', 'failed')`;
}

// Entre dos filas gana siempre la del teléfono. Se heredan el lead y modo
// del LID si faltan en PN. En conflicto prevalece PN, sin cruzar contactos
// de otro lead. Exclusión, opt-out y pausas prevalecen sobre automatización.
async function mergeChats(tx: Tx, pn: WaChat, lid: WaChat): Promise<Prisma.WaChatUncheckedUpdateInput> {
  const hidden = pn.storage === "excluded" || lid.storage === "excluded";
  const optedOutAt = latest(pn.optedOutAt, lid.optedOutAt);
  const all = [pn, lid];
  const optedOut = optedOutAt || all.some(c => c.agentState === "opted_out");
  const paused = all.find(c => c.agentState === "paused_human");
  const escalated = all.find(c => c.agentState === "escalated");
  const pending = all.find(c => c.agentState === "pending");
  const active = !hidden && !optedOut && !paused && !escalated;
  const recent = lid.lastMessageAt && (!pn.lastMessageAt || lid.lastMessageAt > pn.lastMessageAt) ? lid : pn;

  await tx.waAgentRun.updateMany({ where: { chatId: lid.id }, data: { chatId: pn.id } });
  await tx.waOutbox.updateMany({ where: { chatId: lid.id }, data: { chatId: pn.id } });
  if (hidden) {
    await purgeContent(tx, pn.id);
  } else {
    await mergeMessages(tx, pn.id, lid.id);
    if (!active) {
      await tx.waOutbox.updateMany({
        where: { chatId: pn.id, author: "agent", status: { in: ["proposed", "queued"] } },
        data: { status: "cancelled", cancelReason: "merged_inactive" },
      });
    }
  }
  // Libera lidJid antes de asignárselo al superviviente. Si está excluido
  // ON DELETE CASCADE elimina también los mensajes que quedaban en el LID.
  await tx.waChat.delete({ where: { id: lid.id } });
  return {
    leadId: pn.leadId ?? lid.leadId,
    contactId: pn.leadId && lid.leadId && pn.leadId !== lid.leadId ? pn.contactId : pn.contactId ?? lid.contactId,
    pushName: pn.pushName ?? lid.pushName,
    agentMode: pn.agentMode === "off" ? lid.agentMode : pn.agentMode,
    agentState: optedOut ? "opted_out" : hidden ? "idle" : escalated ? "escalated" :
      paused ? "paused_human" : pending ? "pending" : "idle",
    optedOutAt,
    pausedAt: paused?.pausedAt ?? null, pausedReason: paused?.pausedReason ?? null,
    escalatedAt: escalated?.escalatedAt ?? null, escalationReason: escalated?.escalationReason ?? null,
    pendingSince: active ? pending?.pendingSince ?? null : null,
    replyDueAt: active ? pending?.replyDueAt ?? null : null,
    nextFollowUpAt: active ? latest(pn.nextFollowUpAt, lid.nextFollowUpAt) : null,
    followUpCount: Math.max(pn.followUpCount, lid.followUpCount),
    lastInboundAt: latest(pn.lastInboundAt, lid.lastInboundAt),
    lastAgentOutAt: latest(pn.lastAgentOutAt, lid.lastAgentOutAt),
    lastHumanOutAt: latest(pn.lastHumanOutAt, lid.lastHumanOutAt),
    lastMessageAt: recent.lastMessageAt, lastMessagePreviewEnc: recent.lastMessagePreviewEnc,
    summaryEnc: null, summaryUpToMessageId: null,
    version: { increment: 1 },
    ...(hidden ? excluded : {}),
  };
}

type Identity = { jid: string; altJid?: string | null; pushName?: string | null };

export async function resolveChat(input: Identity) {
  const jid = normalizeJid(input.jid);
  const kind = chatKind(jid);
  const alt = kind === "individual" && input.altJid ? normalizeJid(input.altJid) : null;
  const ids = alt && alt !== jid ? [jid, alt].sort() : [jid];
  const lidJid = ids.find(id => id.endsWith("@lid"));
  const pnJid = ids.find(id => id.endsWith("@s.whatsapp.net"));
  if (ids.length === 2 && !(lidJid && pnJid)) throw new Error("WA_IDENTITY_CONFLICT");
  const identity = { lidJid, pnJid, phoneE164: pnJid ? phoneFromJid(pnJid) : undefined };
  const pushName = input.pushName?.trim() || undefined;

  return db.$transaction(async tx => {
    // También bloquea alias aún sin fila. El orden es el mismo con jid/alt invertidos.
    for (const key of ids) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}), 872)`;
    const rows = await tx.$queryRaw<WaChat[]>`
      SELECT * FROM "WaChat" WHERE jid = ${jid} OR "lidJid" = ${lidJid ?? null}
        OR "pnJid" = ${pnJid ?? null} ORDER BY id FOR UPDATE`;
    if (!rows.length) {
      return tx.waChat.create({ data: { jid: pnJid ?? jid, kind, ...identity, pushName } });
    }
    if (rows.some(c => (lidJid && c.lidJid && c.lidJid !== lidJid) || (pnJid && c.pnJid && c.pnJid !== pnJid))) {
      throw new Error("WA_IDENTITY_CONFLICT");
    }
    const keep = rows.find(c => c.pnJid) ?? rows[0];
    const other = rows.find(c => c.id !== keep.id);
    const merged = other ? await mergeChats(tx, keep, other) : {};
    if (!other && (!lidJid || keep.lidJid) && (!pnJid || keep.pnJid) && (!pushName || pushName === keep.pushName)) {
      return keep;
    }
    return tx.waChat.update({
      where: { id: keep.id }, data: { ...identity, ...merged, ...(pushName ? { pushName } : {}) },
    });
  });
}
