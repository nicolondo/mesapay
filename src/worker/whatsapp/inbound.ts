import { storeTransaction } from "@/lib/whatsapp/store/retry";
import { messageId as validId, safeMessage } from "@/lib/whatsapp/wire";
import { databaseNow } from "@/lib/whatsapp/store/clock";
import type { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { decrypt, encrypt } from "@/lib/crypto";
import { db } from "@/lib/db";
import { dropSummaries, resolveChat } from "@/lib/whatsapp/store/chats";
import { lockActiveLease } from "@/lib/whatsapp/store/connection";
import { individualJid as individual } from "@/lib/whatsapp/store/jid";
import { recordMessage } from "@/lib/whatsapp/store/messages";
import type { Identity, WireMessage } from "@/lib/whatsapp/transport";
import { ContactHints, identity, linkWhenReady, pair, type IdentitySession } from "./identities";

export async function inbound(message: WireMessage, epoch: number, historyBatchId?: string, live = false) {
  const safe = safeMessage(message);
  if (!safe) return;
  const { messageId, fromMe, timestampMs, kind, text, mediaMime, quotedWaId, media } = safe;
  const ids = pair(safe)!;
  for (let attempt = 0; ; attempt++) {
    const chat = await resolveChat(ids, "mark", epoch);
    if (!chat) return;
    try {
      if (historyBatchId && !live) await linkWhenReady(chat);
      return await recordMessage({
        chatId: chat.id, waMessageId: messageId, fromMe, kind, text, mediaMime, quotedWaId, media,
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
export async function stageHistory(epoch: number, messages: WireMessage[], identities: Identity[] = [], live = false, hints = new ContactHints()) {
  const aliases = new Map<string, string>();
  const groups = new Map<string, { ids: Identity; messages: WireMessage[] }>();
  const named = new Set<string>();
  for (const info of identities) {
    const ids = pair(info);
    if (ids?.pushName) named.add(ids.jid);
    if (ids) hints.remember(ids);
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
    const primary = pair(msg);
    if (!primary) continue;
    primary.altJid ??= aliases.get(primary.jid);
    const ids = hints.enrich(primary);
    if (ambiguous.has(ids.jid) && !primary.altJid) ids.altJid = undefined;
    const key = ids.jid + "|" + (ids.altJid ?? "");
    const group = groups.get(key) ?? { ids, messages: [] };
    group.messages.push({ ...msg, ...ids });
    groups.set(key, group);
  }
  // Descartar la agenda ajena al buzón antes de persistir datos personales.
  if (!live && (aliases.size || named.size)) {
    const keys = [...new Set([...aliases.keys(), ...named])];
    // Incluir los alias pendientes si PUSH_NAME llega antes de drenar.
    // Un solo parámetro para toda la lista, incluso en agendas grandes.
    const known = await db.$queryRaw<{ jid: string }[]>`
      SELECT k.jid FROM unnest(${keys}::text[]) AS k(jid)
      WHERE EXISTS (SELECT 1 FROM "WaChat" c WHERE k.jid IN (c.jid, c."lidJid", c."pnJid"))
         OR EXISTS (SELECT 1 FROM "WaHistoryBatch" b WHERE b."failedAt" IS NULL AND k.jid IN (b.jid, b."altJid"))`;
    for (const { jid } of known) {
      const ids = hints.enrich({ jid, altJid: aliases.get(jid) });
      if (!groups.has(jid + "|" + (ids.altJid ?? ""))) groups.set(jid, { ids, messages: [] });
    }
  }
  const batches: Prisma.WaHistoryBatchCreateManyInput[] = [];
  // Los bloques en vivo pueden solaparse entre reinicios. Un evento por
  // fila permite intercalarlos por sentAt sin descifrar toda la cola.
  const size = live ? 1 : 25;
  for (const { ids, messages } of groups.values()) {
    messages.sort((a, b) => a.timestampMs - b.timestampMs);
    for (let i = 0; i < Math.max(1, messages.length); i += size) {
      const payload = JSON.stringify({ live, ids, messages: messages.slice(i, i + size) });
      batches.push({
        id: createHash("sha256").update(payload).digest("hex"), jid: ids.jid,
        live, altJid: ids.altJid, payloadEnc: encrypt(payload),
        firstSentAt: messages[i] && new Date(messages[i].timestampMs),
      });
      if (!live && batches.length % 100 === 0) await setImmediate();
    }
  }

  if (live) {
    // El llamante cede este bloque. Soltar los objetos originales antes
    // del primer await incluso si el pool de PostgreSQL está ocupado.
    messages.length = 0;
    groups.clear();
  }
  await storeTransaction(async tx => {
    if (!await lockActiveLease(tx, epoch)) throw new Error("WA_LEASE_LOST");
    // Sólo el alta de bloques es exclusiva. Las purgas bajo sus chats
    // y la resolución de alias comparten el aviso y pueden solaparse.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(873, 1)`;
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
    // Dos bloques solapados deben insertar las claves únicas en el mismo orden.
    data.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    if (data.length) await tx.waHistoryBatch.createMany({ data, skipDuplicates: true });
  }, { timeout: 20_000 });
}

// El cursor es la fila pendiente: tras un corte el siguiente proceso repite
// como máximo este bloque, y recordMessage deduplica las filas ya confirmadas.
export async function drainHistory(epoch: number, interrupted: () => boolean, session?: IdentitySession) {
  const batch = await db.waHistoryBatch.findFirst({
    where: { failedAt: null },
    orderBy: [{ live: "desc" }, { firstSentAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
  });
  if (!batch) return false;
  let payload: { ids: Identity; messages: WireMessage[] };
  try {
    payload = JSON.parse(decrypt(batch.payloadEnc));
    if (payload.ids?.jid !== batch.jid || !individual(batch.jid) || !Array.isArray(payload.messages) ||
        payload.messages.some(m => m?.jid !== batch.jid || !safeMessage(m))) throw new Error("WA_INVALID_BATCH");
  } catch {
    // Sólo aislar datos ilegibles. Un fallo de PostgreSQL debe conservar el
    // cursor para el siguiente intento, sin clasificarlo como corrupción.
    await storeTransaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "WaConnection" WHERE id = 'platform' FOR UPDATE`;
      if (!await lockActiveLease(tx, epoch)) throw new Error("WA_LEASE_LOST");
      const changed = await tx.waHistoryBatch.updateMany({
        where: { id: batch.id, failedAt: null }, data: { failedAt: await databaseNow(tx) },
      });
      if (changed.count) await tx.waConnection.update({
        where: { id: "platform" }, data: { failedBatchCount: { increment: 1 } },
      });
    });
    console.warn("wa:batch_unreadable");
    return true;
  }
  // El índice local de Signal puede estar listo aunque el evento de
  // historial no llevara lidPnMappings. Una consulta por bloque, no por mensaje.
  const altJid = payload.ids.altJid ?? (session && batch.jid.endsWith("@lid")
    ? await session.socket.getPNForLID(batch.jid) ?? undefined : undefined);
  const enrich = (input: Identity) => {
    const ids = pair({ ...input, altJid: input.altJid ?? altJid })!;
    return session?.hints.enrich(ids) ?? ids;
  };
  if (!payload.messages.length) await identity(enrich(payload.ids), epoch);
  for (const message of payload.messages) {
    if (interrupted()) return false;
    await inbound({ ...message, ...enrich(message) }, epoch, batch.id, batch.live);
  }
  await db.waHistoryBatch.deleteMany({ where: { id: batch.id } });
  return true;
}


export async function revoke(jid: string, messageId: string, epoch: number, timestampMs?: number) {
  const primary = individual(jid);
  if (!primary || !validId(messageId)) return;
  // Un aviso de borrado puede adelantarse al drenado del historial. Dejar
  // la clave sin contenido para que el bloque al repetirse no lo restaure.
  await resolveChat({ jid: primary });
  await storeTransaction(async tx => {
    if (!await lockActiveLease(tx, epoch)) throw new Error("WA_LEASE_LOST");
    const [chat] = await tx.$queryRaw<{id: string; lastMessageAt: Date | null}[]>`
      SELECT id, "lastMessageAt" FROM "WaChat" WHERE jid = ${primary} OR "lidJid" = ${primary}
        OR "pnJid" = ${primary} ORDER BY id FOR UPDATE`;
    if (!chat) return;
    const revokedAt = timestampMs && Number.isSafeInteger(timestampMs) && timestampMs > 0 && timestampMs <= 253402300799999
      ? new Date(timestampMs) : await databaseNow(tx);
    const key = { chatId: chat.id, fromMe: false, waMessageId: messageId };
    const row = await tx.waMessage.findUnique({ where: { chatId_fromMe_waMessageId: key } });
    if (!row) {
      const state = await tx.waChat.findUnique({ where: { id: chat.id } });
      if (state?.storage === "full") await tx.waMessage.create({
        data: { ...key, author: "contact", source: "history", kind: "other", sentAt: revokedAt, revokedAt },
      });
      return;
    }
    if (row.revokedAt) {
      if (timestampMs) await tx.waMessage.update({ where: { id: row.id }, data: {
        revokedAt, ...(row.source === "history" && +row.sentAt === +row.revokedAt ? { sentAt: revokedAt } : {}),
      } });
      return;
    }
    await tx.waMessage.update({ where: { id: row.id }, data: { revokedAt, textEnc: null, mediaMime: null, quotedWaId: null, kind: "other" } });
    await tx.waMedia.deleteMany({ where: { messageId: row.id } });
    await dropSummaries(tx, [chat.id]);
    await tx.waChat.update({ where: { id: chat.id }, data: {
      version: { increment: 1 },
      ...(+row.sentAt === chat.lastMessageAt?.getTime() ? { lastMessagePreviewEnc: null } : {}),
    } });
  });
}
