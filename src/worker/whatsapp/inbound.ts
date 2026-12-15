import { messageId as validId, safeMessage } from "@/lib/whatsapp/wire";
import type { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { decrypt, encrypt } from "@/lib/crypto";
import { db } from "@/lib/db";
import { resolveChat } from "@/lib/whatsapp/store/chats";
import { lockActiveLease } from "@/lib/whatsapp/store/connection";
import { individualJid as individual } from "@/lib/whatsapp/store/jid";
import { recordMessage } from "@/lib/whatsapp/store/messages";
import type { Identity, WireMessage } from "@/lib/whatsapp/transport";

function pair(input: Identity) {
  const jid = individual(input.jid);
  if (!jid) return;
  const alt = input.altJid && individual(input.altJid);
  const altJid = alt && alt.endsWith("@lid") !== jid.endsWith("@lid") ? alt : undefined;
  return { jid, altJid, pushName: input.pushName };
}

export async function identity(input: Identity) {
  const ids = pair(input);
  if (ids) return resolveChat(ids, "existing");
}

export async function inbound(message: WireMessage, epoch: number, historyBatchId?: string, live = false) {
  const safe = safeMessage(message);
  if (!safe) return;
  const { messageId, fromMe, timestampMs, kind, text, mediaMime, quotedWaId } = safe;
  const ids = pair(safe)!;
  for (let attempt = 0; ; attempt++) {
    const chat = await resolveChat(ids, "mark");
    if (!chat) return;
    try {
      return await recordMessage({
        chatId: chat.id, waMessageId: messageId, fromMe, kind, text, mediaMime, quotedWaId,
        sentAt: new Date(timestampMs), source: historyBatchId && !live ? "history" : "live",
      }, { epoch, historyBatchId, pauseOnOwner: true });
    } catch (error) {
      // Una fusión paralela entre resolveChat y lockChat puede retirar el id.
      if (attempt || !(error instanceof Error) || error.message !== "WA_CHAT_NOT_FOUND") throw error;
    }
  }
}

// Una transacción por evento de la biblioteca, antes de empezar a importarlo.
// Cada bloque contiene un único par de alias: excluir borra también lo pendiente.
export async function stageHistory(epoch: number, messages: WireMessage[], identities: Identity[] = [], live = false) {
  const aliases = new Map<string, string>();
  const groups = new Map<string, { ids: Identity; messages: WireMessage[] }>();
  for (const info of identities) {
    const ids = pair(info);
    if (!ids?.altJid) continue;
    aliases.set(ids.jid, ids.altJid);
    aliases.set(ids.altJid, ids.jid);

  }
  // También puede venir el único mapeo en remoteJidAlt de un mensaje.
  // Aplicarlo a los demás del mismo lote sólo si no es contradictorio.
  const ambiguous = new Set<string>();
  for (const msg of messages) {
    if (!msg.altJid) continue;
    const ids = pair(msg);
    if (!ids?.altJid) continue;
    for (const [jid, alt] of [[ids.jid, ids.altJid], [ids.altJid, ids.jid]]) {
      if (aliases.has(jid) && aliases.get(jid) !== alt) ambiguous.add(jid);
      aliases.set(jid, alt);
    }
  }
  for (const jid of ambiguous) aliases.delete(jid);
  for (const raw of messages) {
    const msg = safeMessage(raw);
    if (!msg) continue;
    const ids = pair(msg);
    if (!ids) continue;
    ids.altJid ??= aliases.get(ids.jid);
    const key = ids.jid + "|" + (ids.altJid ?? "");
    const group = groups.get(key) ?? { ids, messages: [] };
    group.messages.push({ ...msg, ...ids });
    groups.set(key, group);
  }
  // Descartar la agenda ajena al buzón antes de persistir datos personales.
  if (aliases.size) {
    const keys = [...aliases.keys()];
    const known = await db.waChat.findMany({ where: { OR: [
      { jid: { in: keys } }, { lidJid: { in: keys } }, { pnJid: { in: keys } },
    ] }, select: { jid: true, lidJid: true, pnJid: true } });
    for (const c of known) {
      const jid = [c.jid, c.lidJid, c.pnJid].find(j => j && aliases.has(j));
      if (jid) groups.set(jid, { ids: { jid, altJid: aliases.get(jid) }, messages: [] });
    }
  }
  const batches: Prisma.WaHistoryBatchCreateManyInput[] = [];
  for (const { ids, messages } of groups.values()) {
    for (let i = 0; i < Math.max(1, messages.length); i += 25) {
      const payload = JSON.stringify({ live, ids, messages: messages.slice(i, i + 25) });
      batches.push({
        id: createHash("sha256").update(payload).digest("hex"), jid: ids.jid,
        live, altJid: ids.altJid, payloadEnc: encrypt(payload),
      });
      if (batches.length % 100 === 0) await setImmediate();
    }
  }

  await db.$transaction(async tx => {
    if (!await lockActiveLease(tx, epoch)) throw new Error("WA_LEASE_LOST");
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(873, 1)`;
    const excluded = await tx.waChat.findMany({
      where: { storage: "excluded" }, select: { jid: true, pnJid: true, lidJid: true },
    });
    const blocked = new Set(excluded.flatMap(c => [c.jid, c.pnJid, c.lidJid]));
    const data = batches.filter(b => !blocked.has(b.jid) && !(b.altJid && blocked.has(b.altJid)));
    // Aprender el alias de un chat excluido sin guardar su contenido.
    for (const [jid, altJid] of aliases) {
      if (blocked.has(jid) && !blocked.has(altJid)) {
        const payload = JSON.stringify({ ids: { jid, altJid }, messages: [] });
        data.push({ id: createHash("sha256").update(payload).digest("hex"), jid, altJid, payloadEnc: encrypt(payload) });
      }
    }
    if (data.length) await tx.waHistoryBatch.createMany({ data, skipDuplicates: true });
  }, { timeout: 20_000 });
}

// El cursor es la fila pendiente: tras un corte el siguiente proceso repite
// como máximo este bloque, y recordMessage deduplica las filas ya confirmadas.
export async function drainHistory(epoch: number, interrupted: () => boolean) {
  const batch = await db.waHistoryBatch.findFirst({ orderBy: [{ live: "desc" }, { createdAt: "asc" }, { id: "asc" }] });
  if (!batch) return false;
  const payload: { ids: Identity; messages: WireMessage[] } = JSON.parse(decrypt(batch.payloadEnc));
  if (!payload.messages.length) await identity(payload.ids);
  for (const message of payload.messages) {
    if (interrupted()) return false;
    await inbound(message, epoch, batch.id, batch.live);
  }
  await db.waHistoryBatch.deleteMany({ where: { id: batch.id } });
  return true;
}


export async function revoke(jid: string, messageId: string, epoch: number) {
  const primary = individual(jid);
  if (!primary || !validId(messageId)) return;
  // Un aviso de borrado puede adelantarse al drenado del historial. Dejar
  // la clave sin contenido para que el bloque al repetirse no lo restaure.
  await resolveChat({ jid: primary });
  await db.$transaction(async tx => {
    if (!await lockActiveLease(tx, epoch)) throw new Error("WA_LEASE_LOST");
    const [chat] = await tx.$queryRaw<{id: string; lastMessageAt: Date | null}[]>`
      SELECT id, "lastMessageAt" FROM "WaChat" WHERE jid = ${primary} OR "lidJid" = ${primary}
        OR "pnJid" = ${primary} FOR UPDATE`;
    if (!chat) return;
    const key = { chatId: chat.id, fromMe: false, waMessageId: messageId };
    const row = await tx.waMessage.findUnique({ where: { chatId_fromMe_waMessageId: key } });
    if (!row) {
      const state = await tx.waChat.findUnique({ where: { id: chat.id } });
      if (state?.storage === "full") await tx.waMessage.create({
        data: { ...key, author: "contact", source: "history", kind: "other", sentAt: new Date() },
      });
      return;
    }
    await tx.waMessage.update({ where: { id: row.id }, data: { textEnc: null, mediaMime: null, quotedWaId: null, kind: "other" } });
    await tx.waChat.update({ where: { id: chat.id }, data: {
      summaryEnc: null, summaryUpToMessageId: null, version: { increment: 1 },
      ...(+row.sentAt === chat.lastMessageAt?.getTime() ? { lastMessagePreviewEnc: null } : {}),
    } });
  });
}
