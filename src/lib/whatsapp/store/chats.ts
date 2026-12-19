import { nameRank } from "../wire";
import { lockActiveLease } from "./connection";
import { lockCrmPhones, lockHistoryPurge } from "./locks";
import { storeTransaction } from "./retry";
import { databaseNow } from "./clock";
import { ensureLeadForChat } from "../crm";
import { Prisma, type WaChat } from "@prisma/client";
import { db } from "@/lib/db";
import { decrypt, encrypt, tryDecrypt } from "@/lib/crypto";
import { chatKind, normalizeJid, phoneFromJid } from "./jid";

type Tx = Prisma.TransactionClient;

// Serializa registro, encolado y exclusión con la fusión. Si el id desapareció
// durante una fusión el llamador debe volver a resolver el JID del evento.
export async function lockChat(tx: Tx, chatId: string) {
  const [chat] = await tx.$queryRaw<WaChat[]>`SELECT * FROM "WaChat" WHERE id = ${chatId} FOR UPDATE`;
  if (!chat) throw new Error("WA_CHAT_NOT_FOUND");
  return chat;
}

/**
 * Borra el resumen de estos chats e invalida sus trabajos en curso, en la
 * misma transacción que el cambio que lo exige (baja, exclusión, revocación,
 * fusión, desactivación o historial anterior al corte). El llamador ya tiene
 * los chats bloqueados.
 */
/**
 * La ÚNICA condición «resumible» (función SQL wa_summary_allowed de la
 * migración 20261219130000). Se usa para generar, guardar y mostrar; los
 * disparadores de WaChat borran el resumen de cualquier chat que deje de
 * cumplirla en la misma escritura.
 */
export const summaryAllowedSql = (alias = "c") => Prisma.sql`wa_summary_allowed(${Prisma.raw(alias)}.kind::text,
  ${Prisma.raw(alias)}.storage::text, ${Prisma.raw(alias)}."optedOutAt", ${Prisma.raw(alias)}."agentState"::text,
  ${Prisma.raw(alias)}."agentMode"::text, ${Prisma.raw(alias)}."identityConflictAt")`;

export async function dropSummaries(tx: Tx, chatIds: string[], clear = true) {
  if (!chatIds.length) return;
  // Filas hijas en orden de id, como la limpieza de vencidos y el disparador.
  await tx.$executeRaw`UPDATE "WaSummaryRun" SET outcome = 'superseded', "finishedAt" = ${await databaseNow(tx)}
    WHERE id IN (SELECT id FROM "WaSummaryRun" WHERE "chatId" = ANY(${chatIds}::text[]) AND outcome IS NULL ORDER BY id FOR UPDATE)`;
  if (clear) await tx.waChat.updateMany({ where: { id: { in: chatIds } }, data: { summaryEnc: null, summaryUpToMessageId: null } });
}

async function purgeContent(tx: Tx, chat: WaChat, other?: WaChat) {
  const chatId = chat.id;
  const aliases = [chat.jid, chat.lidJid, chat.pnJid, other?.jid, other?.lidJid, other?.pnJid]
    .filter((value): value is string => !!value);
  const batches = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "WaHistoryBatch"
    WHERE jid = ANY(${aliases}::text[]) OR "altJid" = ANY(${aliases}::text[]) ORDER BY id FOR UPDATE`;
  if (batches.length) await tx.waHistoryBatch.deleteMany({ where: { id: { in: batches.map(row => row.id) } } });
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
  await tx.waAgentRun.updateMany({ where: { chatId }, data: { lastInboundMessageId: null, toolCallsEnc: null } });
  await dropSummaries(tx, [chatId, ...(other ? [other.id] : [])]);
}

const excluded = {
  storage: "excluded", agentMode: "off", pendingSince: null, replyDueAt: null,
  nextFollowUpAt: null, lastMessageAt: null, lastMessagePreviewEnc: null,
  summaryEnc: null, summaryUpToMessageId: null, pausedAt: null, pausedReason: null,
  escalatedAt: null, escalationCode: null, escalationNoteEnc: null,
} as const;

export async function clearIdentityConflict(chatId: string, expectedVersion: number): Promise<boolean> {
  const { count } = await db.waChat.updateMany({
    where: { id: chatId, version: expectedVersion, identityConflictAt: { not: null } },
    data: { identityConflictAt: null, version: { increment: 1 } },
  });
  return count === 1;
}

export async function cancelForOptOut(tx: Tx, chatId: string) {
  await tx.waOutbox.updateMany({
    where: { chatId, OR: [{ status: "proposed" }, { status: "queued", author: "agent" }] },
    data: { status: "cancelled", cancelReason: "opted_out" },
  });
}

export async function excludeChat(chatId: string, tx?: Tx): Promise<WaChat> {
  if (!tx) return storeTransaction(client => excludeChat(chatId, client));
  await lockHistoryPurge(tx);
  const chat = await lockChat(tx, chatId);
  await purgeContent(tx, chat);
  return tx.waChat.update({
    where: { id: chatId },
    data: {
      ...excluded, version: { increment: 1 },
      agentState: chat.optedOutAt || chat.agentState === "opted_out" ? "opted_out" : "idle",
    },
  });
}

export async function includeChat(chatId: string) {
  return db.waChat.update({
    where: { id: chatId }, data: { storage: "full", version: { increment: 1 } },
  });
}

type Transition = Partial<Pick<WaChat,
  "agentMode" | "agentState" | "pendingSince" | "replyDueAt" | "pausedAt" | "pausedReason"
  | "escalatedAt" | "escalationCode" | "nextFollowUpAt" | "followUpCount" | "optedOutAt"
  | "leadId" | "contactId"
>> & { escalationNote?: string | null };

// El bloqueo de lectura impide que una edición concurrente cambie de lead al
// contacto entre esta comprobación y la escritura del chat.
async function validContact(tx: Tx, leadId: string | null, contactId: string | null) {
  if (!contactId) return true;
  if (!leadId) return false;
  const rows = await tx.$queryRaw`SELECT id FROM "CrmContact"
    WHERE id = ${contactId} AND "leadId" = ${leadId} FOR SHARE`;
  return Array.isArray(rows) && rows.length === 1;
}

export async function transitionChat(chatId: string, version: number, changes: Transition) {
  const { escalationNote, ...fields } = changes;
  return storeTransaction(async tx => {
    if (changes.agentMode && changes.agentMode !== "off") await lockCrmPhones(tx, [chatId]);
    const [chat] = await tx.$queryRaw<WaChat[]>`SELECT * FROM "WaChat"
      WHERE id = ${chatId} AND version = ${version} FOR UPDATE`;
    if (!chat) return false;
    const previousOptOut = chat.agentState === "opted_out" || !!chat.optedOutAt;
    const state = changes.agentState ?? chat.agentState;
    if (previousOptOut && state !== "opted_out" && changes.optedOutAt !== null) return false;
    if (state === "opted_out" && changes.optedOutAt === null) return false;
    if (state !== "opted_out" && changes.optedOutAt) return false;
    const lead = changes.leadId === undefined ? chat.leadId : changes.leadId;
    const contact = changes.contactId === undefined ? chat.contactId : changes.contactId;
    if (!await validContact(tx, lead, contact)) return false;
    const { count } = await tx.waChat.updateMany({
      where: { id: chatId, version, storage: "full", kind: "individual", leadId: chat.leadId, contactId: chat.contactId },
      data: {
        ...fields, version: { increment: 1 },
        // Una baja borra también el resumen: ya no se va a usar.
        ...(state === "opted_out" ? { optedOutAt: changes.optedOutAt ?? chat.optedOutAt ?? await databaseNow(tx),
          summaryEnc: null, summaryUpToMessageId: null } : {}),
        escalationNoteEnc: escalationNote === undefined ? undefined : escalationNote === null ? null : encrypt(escalationNote),
      },
    });
    if (count && changes.agentMode && changes.agentMode !== "off") await ensureLeadForChat(chatId, tx);
    if (count && state === "opted_out") await dropSummaries(tx, [chatId]);
    if (count && (changes.agentMode === "off" || state === "opted_out" || state === "paused_human")) {
      if (state === "opted_out") await cancelForOptOut(tx, chatId);
      else await tx.waOutbox.updateMany({
        where: { chatId, author: "agent", status: { in: ["proposed", "queued", "sending"] }, socketWriteAt: null },
        data: { status: "cancelled", cancelReason: "manual" },
      });
      await tx.waChat.update({ where: { id: chatId }, data: {
        pendingSince: null, replyDueAt: null, nextFollowUpAt: null,
        ...(["running", "pending"].includes(state) ? { agentState: "idle" } : {}),
      } });
    }
    return count === 1;
  });
}

function latest(a: Date | null, b: Date | null) {
  return a && b ? (a > b ? a : b) : a ?? b;
}

// Carga de resumen (agent/summary.ts) con el corte trasladado. undefined: no
// es una carga de resumen reconocible y se deja como está.
function rewriteSummaryCut(summaryEnc: string | null, id: string, at: Date) {
  const raw = summaryEnc && tryDecrypt(summaryEnc);
  if (!raw) return undefined;
  try {
    const payload = JSON.parse(raw) as { v?: number; upTo?: { id: string; at: string } };
    if (payload?.v !== 1 || !payload.upTo) return undefined;
    return encrypt(JSON.stringify({ ...payload, upTo: { id, at: at.toISOString() } }));
  } catch { return undefined; }
}

async function mergeMessages(tx: Tx, keep: string, remove: string) {
  // Conservar la copia enlazada al outbox (índice único), y a igualdad la
  // del número. Resolver todas las referencias antes de borrar la otra copia.
  const pairs = Prisma.sql`
    SELECT a.id AS survivor, b.id AS duplicate
    FROM "WaMessage" a JOIN "WaMessage" b
      ON a."waMessageId" = b."waMessageId" AND a."fromMe" = b."fromMe"
    WHERE a."chatId" IN (${keep}, ${remove}) AND b."chatId" IN (${keep}, ${remove})
      AND a."chatId" <> b."chatId"
      AND (a."outboxId" IS NOT NULL, a."chatId" = ${keep})
        > (b."outboxId" IS NOT NULL, b."chatId" = ${keep})`;
  await tx.$executeRaw`
    UPDATE "WaAgentRun" r SET "lastInboundMessageId" = p.survivor
    FROM (${pairs}) p WHERE r."chatId" IN (${keep}, ${remove}) AND r."lastInboundMessageId" = p.duplicate`;
  // El corte del resumen sigue al mensaje superviviente (#684) y la carga
  // cifrada se reescribe con el mismo corte: puntero y carga siempre coinciden.
  const moved = await tx.$queryRaw<{ id: string; summaryEnc: string | null; survivor: string; at: Date }[]>`
    SELECT c.id, c."summaryEnc", p.survivor, a."sentAt" AS at FROM "WaChat" c
      JOIN (${pairs}) p ON c."summaryUpToMessageId" = p.duplicate JOIN "WaMessage" a ON a.id = p.survivor
     WHERE c.id IN (${keep}, ${remove})`;
  await tx.$executeRaw`
    UPDATE "WaChat" c SET "summaryUpToMessageId" = p.survivor
    FROM (${pairs}) p WHERE c.id IN (${keep}, ${remove}) AND c."summaryUpToMessageId" = p.duplicate`;
  for (const row of moved) {
    const payload = rewriteSummaryCut(row.summaryEnc, row.survivor, row.at);
    if (payload !== undefined) await tx.waChat.update({ where: { id: row.id }, data: { summaryEnc: payload } });
  }
  await tx.$executeRaw`
    UPDATE "WaMessage" a SET "revokedAt" = coalesce(a."revokedAt", b."revokedAt"),
      "textEnc" = CASE WHEN a."revokedAt" IS NULL AND b."revokedAt" IS NULL THEN coalesce(a."textEnc", b."textEnc") END,
      "mediaMime" = CASE WHEN a."revokedAt" IS NULL AND b."revokedAt" IS NULL THEN a."mediaMime" END,
      "quotedWaId" = CASE WHEN a."revokedAt" IS NULL AND b."revokedAt" IS NULL THEN a."quotedWaId" END,
      kind = CASE WHEN a."revokedAt" IS NULL AND b."revokedAt" IS NULL THEN a.kind ELSE 'other' END,
      "agentRunId" = coalesce(a."agentRunId", b."agentRunId"),
      status = CASE WHEN a.status = 'failed' THEN b.status WHEN b.status = 'failed' THEN a.status
                    ELSE greatest(a.status, b.status) END
    FROM (${pairs}) p JOIN "WaMessage" b ON b.id = p.duplicate WHERE a.id = p.survivor`;
  // El archivo sigue al mensaje que sobrevive, salvo que quede eliminado.
  await tx.$executeRaw`
    DELETE FROM "WaMedia" d USING (${pairs}) p JOIN "WaMessage" a ON a.id = p.survivor
     WHERE d."messageId" IN (p.survivor, p.duplicate) AND a."revokedAt" IS NOT NULL`;
  // Un archivo ya descargado en el duplicado gana a uno sin descargar.
  await tx.$executeRaw`
    DELETE FROM "WaMedia" s USING (${pairs}) p JOIN "WaMedia" d ON d."messageId" = p.duplicate
     WHERE s."messageId" = p.survivor AND s.status <> 'ready' AND d.status = 'ready'`;
  await tx.$executeRaw`
    UPDATE "WaMedia" d SET "messageId" = p.survivor FROM (${pairs}) p
     WHERE d."messageId" = p.duplicate AND NOT EXISTS (SELECT 1 FROM "WaMedia" s WHERE s."messageId" = p.survivor)`;
  await tx.$executeRaw`DELETE FROM "WaMessage" m USING (${pairs}) p WHERE m.id = p.duplicate`;
  await tx.waMessage.updateMany({ where: { chatId: remove }, data: { chatId: keep } });

  // El eco pudo llegar por el otro alias antes de conocer la equivalencia.
  // Al descubrirlo aquí, tampoco se debe volver a enviar ese mensaje.
  await tx.$executeRaw`
    UPDATE "WaMessage" m SET "outboxId" = o.id, author = o.author, "agentRunId" = coalesce(o."agentRunId", m."agentRunId")
      FROM "WaOutbox" o
     WHERE m."chatId" = ${keep} AND o."chatId" = m."chatId" AND m."fromMe"
       AND m."waMessageId" = o."waMessageId" AND m."outboxId" IS NULL`;
  await tx.$executeRaw`
    UPDATE "WaOutbox" o SET status = 'sent', "sentAt" = m."sentAt", "lastError" = NULL
      FROM "WaMessage" m
     WHERE o."chatId" = ${keep} AND m."outboxId" = o.id
       AND o.status IN ('sending', 'uncertain', 'queued', 'failed')`;
}

// Gana la fila del número. Sólo un número sin actividad puede heredar el
// modo del LID. Si dos conversaciones activas discrepan, el dueño debe
// habilitar de nuevo el agente. Ningún trabajo en curso sobrevive a la unión.
async function mergeChats(tx: Tx, pn: WaChat, lid: WaChat): Promise<Prisma.WaChatUncheckedUpdateInput> {
  const hidden = pn.storage === "excluded" || lid.storage === "excluded";
  const optedOutAt = latest(pn.optedOutAt, lid.optedOutAt);
  const all = [pn, lid];
  const optedOut = optedOutAt || all.some(c => c.agentState === "opted_out");
  const paused = all.find(c => c.agentState === "paused_human");
  const escalated = all.find(c => c.agentState === "escalated");
  const hasActivity = async (c: WaChat) => !!(c.lastHumanOutAt || c.lastMessageAt ||
    await tx.waMessage.findFirst({ where: { chatId: c.id }, select: { id: true } }));
  const pnActive = await hasActivity(pn);
  const lidActive = await hasActivity(lid);
  let mode = pn.agentMode;
  if (!pnActive && (lidActive || mode === "off")) mode = lid.agentMode;
  if (pnActive && lidActive && mode !== lid.agentMode) mode = "off";
  const active = mode !== "off" && !hidden && !optedOut && !paused && !escalated;
  const leadId = pn.leadId ?? lid.leadId;
  let contactId: string | null = null;
  for (const row of all) {
    if (row.contactId && await validContact(tx, leadId, row.contactId)) {
      contactId = row.contactId;
      break;
    }
  }
  const recent = lid.lastMessageAt && (!pn.lastMessageAt || lid.lastMessageAt > pn.lastMessageAt) ? lid : pn;

  await tx.waAgentRun.updateMany({ where: { chatId: lid.id }, data: { chatId: pn.id } });
  // Conservar el consumo del día (el borrado en cascada devolvía cupo) e
  // invalidar los trabajos en curso de ambos alias: la fusión cambia la autorización.
  await tx.waSummaryRun.updateMany({ where: { chatId: lid.id }, data: { chatId: pn.id } });
  await dropSummaries(tx, [pn.id], false);
  await tx.waOutbox.updateMany({ where: { chatId: lid.id }, data: { chatId: pn.id } });
  // La fusión cambia la autorización: cancelar los contactos de venta sin enviar.
  await tx.waOutbox.updateMany({
    where: { chatId: pn.id, status: { in: ["proposed", "queued"] }, socketWriteAt: null, agentRun: { trigger: "followup", mode: "sales" } },
    data: { status: "cancelled", cancelReason: "superseded" },
  });
  // Antes de mover filas, comprobar si un mensaje ausente del resumen
  // quedaría detrás de su cursor. Un duplicado ya estaba cubierto.
  if (!hidden && all.some(c => c.summaryUpToMessageId)) {
    await tx.$executeRaw`
      UPDATE "WaChat" c SET "summaryEnc" = NULL, "summaryUpToMessageId" = NULL
        FROM "WaMessage" cutoff
       WHERE c.id IN (${pn.id}, ${lid.id}) AND c."summaryUpToMessageId" = cutoff.id
         AND EXISTS (
           SELECT 1 FROM "WaMessage" other
           WHERE other."chatId" IN (${pn.id}, ${lid.id}) AND other."chatId" <> c.id
             AND other."sentAt" <= cutoff."sentAt"
             AND NOT EXISTS (SELECT 1 FROM "WaMessage" m WHERE m."chatId" = c.id
               AND m."fromMe" = other."fromMe" AND m."waMessageId" = other."waMessageId")
         )`;
  }
  if (hidden) {
    await purgeContent(tx, pn, lid);
  } else {
    await mergeMessages(tx, pn.id, lid.id);
    if (optedOut) await cancelForOptOut(tx, pn.id);
    else if (!active) {
      await tx.waOutbox.updateMany({
        where: { chatId: pn.id, author: "agent", status: { in: ["proposed", "queued", "sending"] }, socketWriteAt: null },
        data: { status: "cancelled", cancelReason: "merged_inactive" },
      });
    }
  }
  const revoked = !hidden && await tx.waMessage.findFirst({
    where: { chatId: pn.id, revokedAt: { not: null } }, select: { id: true },
  });
  // Nunca copiar un resumen a un chat que no puede tenerlo.
  const summary = hidden || revoked || optedOut ? null : await tx.waChat.findFirst({
    where: { id: { in: [pn.id, lid.id] }, summaryUpToMessageId: { not: null } },
    orderBy: [{ lastMessageAt: { sort: "desc", nulls: "last" } }, { id: "asc" }],
    select: { summaryEnc: true, summaryUpToMessageId: true },
  });
  // Libera lidJid antes de asignárselo al superviviente. Si está excluido
  // ON DELETE CASCADE elimina también los mensajes que quedaban en el LID.
  await tx.waChat.delete({ where: { id: lid.id } });
  return {
    identityConflictAt: latest(pn.identityConflictAt, lid.identityConflictAt),
    leadId, contactId,
    agentMode: mode,
    agentState: optedOut ? "opted_out" : hidden ? "idle" : escalated ? "escalated" :
      paused ? "paused_human" : "idle",
    optedOutAt,
    pausedAt: paused?.pausedAt ?? null, pausedReason: paused?.pausedReason ?? null,
    escalatedAt: escalated?.escalatedAt ?? null, escalationCode: escalated?.escalationCode ?? null,
    escalationNoteEnc: escalated?.escalationNoteEnc ?? null, pendingSince: null, replyDueAt: null,
    nextFollowUpAt: active ? latest(pn.nextFollowUpAt, lid.nextFollowUpAt) : null,
    followUpAnchorAt: pn.followUpAnchorAt > lid.followUpAnchorAt ? pn.followUpAnchorAt : lid.followUpAnchorAt,
    followUpCount: Math.max(pn.followUpCount, lid.followUpCount),
    lastInboundAt: latest(pn.lastInboundAt, lid.lastInboundAt),
    lastAgentOutAt: latest(pn.lastAgentOutAt, lid.lastAgentOutAt),
    lastHumanOutAt: latest(pn.lastHumanOutAt, lid.lastHumanOutAt),
    lastMessageAt: recent.lastMessageAt, lastMessagePreviewEnc: revoked && recent.lastMessageAt &&
      await tx.waMessage.findFirst({ where: { chatId: pn.id, sentAt: recent.lastMessageAt, revokedAt: { not: null } } })
      ? null : recent.lastMessagePreviewEnc,
    summaryEnc: summary?.summaryEnc ?? null, summaryUpToMessageId: summary?.summaryUpToMessageId ?? null,
    version: { increment: 1 },
    ...(hidden ? excluded : {}),
  };
}

type Identity = { jid: string; altJid?: string | null; pushName?: string | null; nameSource?: WaChat["pushNameSource"] };

export function resolveChat(input: Identity, onConflict?: "throw" | "mark", epoch?: number): Promise<WaChat>;
export function resolveChat(input: Identity, onConflict: "existing", epoch?: number): Promise<WaChat | null>;
export async function resolveChat(input: Identity, onConflict: "throw" | "mark" | "existing" = "throw", epoch?: number) {
  const jid = normalizeJid(input.jid);
  const kind = chatKind(jid);
  const alt = kind === "individual" && input.altJid ? normalizeJid(input.altJid) : null;
  const ids = alt && alt !== jid ? [jid, alt].sort() : [jid];
  const lidJid = ids.find(id => id.endsWith("@lid"));
  const pnJid = ids.find(id => id.endsWith("@s.whatsapp.net"));
  if (ids.length === 2 && !(lidJid && pnJid)) throw new Error("WA_IDENTITY_CONFLICT");
  const identity = { lidJid, pnJid, phoneE164: pnJid ? phoneFromJid(pnJid) : undefined };
  const pushName = input.pushName?.trim().slice(0, 200) || undefined;
  const source = input.nameSource ?? "push";

  return storeTransaction(async tx => {
    if (epoch !== undefined && !await lockActiveLease(tx, epoch)) throw new Error("WA_LEASE_LOST");
    // También bloquea alias aún sin fila. El orden es el mismo con jid/alt invertidos.
    for (const key of ids) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}), 872)`;
    // Sólo un par de alias puede fusionar o ampliar un chat excluido.
    if (ids.length === 2) {
      await lockHistoryPurge(tx);
      // Una fusión traslada resúmenes, propuestas y pertenencia entre chats:
      // nunca se solapa con guardar ajustes (FOR UPDATE de la misma fila), que
      // así barre el conjunto completo con una sola selección (locks.ts).
      await tx.$queryRaw`SELECT id FROM "WaAgentSettings" WHERE id = 'platform' FOR SHARE`;
    }
    const rows = await tx.$queryRaw<WaChat[]>`
      SELECT * FROM "WaChat" WHERE jid = ${jid} OR "lidJid" = ${lidJid ?? null}
        OR "pnJid" = ${pnJid ?? null} ORDER BY id FOR UPDATE`;
    if (!rows.length) {
      if (onConflict === "existing") return null;
      return tx.waChat.create({ data: { jid: pnJid ?? jid, kind, ...identity, pushNameEnc: pushName && encrypt(pushName), pushNameSource: pushName ? source : "push" } });
    }
    if (rows.some(c => (lidJid && c.lidJid && c.lidJid !== lidJid) || (pnJid && c.pnJid && c.pnJid !== pnJid))) {
      if (onConflict === "throw") throw new Error("WA_IDENTITY_CONFLICT");
      // Número reciclado o cambio de LID: conservar los vínculos anteriores.
      // Sólo confiar en el identificador principal del evento.
      const primary = rows.find(c => c.jid === jid || c.lidJid === jid || c.pnJid === jid);
      if (primary?.identityConflictAt && onConflict === "existing") return primary;
      const identityConflictAt = await databaseNow(tx);
      if (primary) return tx.waChat.update({
        where: { id: primary.id }, data: { identityConflictAt, version: { increment: 1 } },
      });
      if (onConflict === "existing") return null;
      return tx.waChat.create({ data: {
        jid, kind, identityConflictAt, phoneE164: phoneFromJid(jid),
        ...(jid.endsWith("@lid") ? { lidJid: jid } : { pnJid: jid }),
      } });
    }
    const keep = rows.find(c => c.pnJid) ?? rows[0];
    const other = rows.find(c => c.id !== keep.id);
    const merged = other ? await mergeChats(tx, keep, other) : {};
    // Comparar también la procedencia del nombre de la fila absorbida.
    const best = other?.pushNameEnc && (!keep.pushNameEnc ||
      nameRank[other.pushNameSource] > nameRank[keep.pushNameSource]) ? other : keep;
    const replace = pushName && (!best.pushNameEnc || nameRank[source] > nameRank[best.pushNameSource] ||
      (source === best.pushNameSource && pushName !== decrypt(best.pushNameEnc)));
    const name = replace ? { pushNameEnc: encrypt(pushName), pushNameSource: source }
      : best !== keep ? { pushNameEnc: best.pushNameEnc, pushNameSource: best.pushNameSource } : {};
    const phone = identity.phoneE164 ?? (keep.pnJid && phoneFromJid(keep.pnJid));
    if (!other && (!lidJid || keep.lidJid) && (!pnJid || keep.pnJid) && !replace && (!phone || keep.phoneE164)) return keep;
    if (!other && keep.storage === "excluded" && ((lidJid && !keep.lidJid) || (pnJid && !keep.pnJid))) {
      await purgeContent(tx, { ...keep, lidJid: lidJid ?? keep.lidJid, pnJid: pnJid ?? keep.pnJid });
    }
    return tx.waChat.update({
      where: { id: keep.id }, data: { ...identity, phoneE164: keep.phoneE164 ?? phone, ...merged, ...name },
    });
  });
}
