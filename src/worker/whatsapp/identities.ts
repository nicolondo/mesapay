import type { WaChat } from "@prisma/client";
import { db } from "@/lib/db";
import { ensureLeadForChat } from "@/lib/whatsapp/crm";
import { resolveChat } from "@/lib/whatsapp/store/chats";
import { individualJid, phoneFromJid } from "@/lib/whatsapp/store/jid";
import type { Identity, Transport } from "@/lib/whatsapp/transport";
import { nameRank } from "@/lib/whatsapp/wire";

export function pair(input: Identity): Identity | undefined {
  const jid = individualJid(input.jid);
  if (!jid) return;
  const alt = input.altJid && individualJid(input.altJid);
  const altJid = alt && alt.endsWith("@lid") !== jid.endsWith("@lid") ? alt : undefined;
  return { jid, altJid, pushName: input.pushName, nameSource: input.nameSource };
}

function prefer(a: Identity, b?: Identity) {
  return b?.pushName && (!a.pushName || nameRank[b.nameSource ?? "push"] > nameRank[a.nameSource ?? "push"])
    ? { ...a, pushName: b.pushName, nameSource: b.nameSource } : a;
}

// PUSH_NAME y las actualizaciones de agenda pueden preceder al primer
// mensaje. Sólo se conservan en memoria, acotadas a este socket.
export class ContactHints {
  private readonly entries = new Map<string, Identity>();

  remember(input: Identity) {
    const ids = pair(input);
    if (!ids) return;
    const put = (entry: Identity) => {
      const previous = this.entries.get(entry.jid);
      this.entries.set(entry.jid, prefer({ ...entry, altJid: entry.altJid ?? previous?.altJid }, previous));
      if (this.entries.size > 4096) this.entries.delete(this.entries.keys().next().value!);
    };
    put(ids);
    if (ids.altJid) put({ jid: ids.altJid, altJid: ids.jid });
  }

  enrich(ids: Identity) {
    const hint = this.entries.get(ids.jid);
    const altJid = ids.altJid ?? hint?.altJid;
    const other = altJid ? this.entries.get(altJid) : undefined;
    const direct = prefer({ ...ids, altJid }, hint);
    return other?.altJid && other.altJid !== ids.jid ? direct : prefer(direct, other);
  }
}

export async function identity(input: Identity, epoch: number) {
  const ids = pair(input);
  if (!ids) return;
  await linkWhenReady(await resolveChat(ids, "existing", epoch));
}

export async function linkWhenReady(chat: WaChat | null) {
  // La vinculación puede haberse solicitado antes de conocer el teléfono.
  // Iniciar otra transacción para reservar el teléfono antes de tomar el chat.
  if (chat?.phoneE164 && chat.agentMode !== "off" && !chat.identityConflictAt && !chat.leadId)
    await ensureLeadForChat(chat.id);
}

export type IdentitySession = { socket: Transport; hints: ContactHints; abort: AbortController; cursor?: string };

// Una página en la apertura y el resto en el bucle de drenado. El cursor
// avanza también si faltan claves o hay identificadores de servicio.
export async function reconcilePage(session: IdentitySession, epoch: number) {
  const limit = 64;
  const after = session.cursor;
  session.cursor = undefined;
  const rows = await db.waChat.findMany({
    where: { id: { gt: after }, kind: "individual", identityConflictAt: null,
      OR: [{ pnJid: null }, { phoneE164: null }] },
    orderBy: { id: "asc" }, take: limit, select: { id: true, jid: true, lidJid: true, pnJid: true },
  });
  // Otro lote puede haber solicitado un barrido desde el inicio durante la consulta.
  if (rows.length === limit) session.cursor ??= rows.at(-1)!.id;
  for (const row of rows) {
    if (session.abort.signal.aborted) return;
    const jid = individualJid(row.lidJid ?? row.jid);
    if (!jid) continue;
    const pn = row.pnJid ?? (jid.endsWith("@lid") ? await session.socket.getPNForLID(jid) : jid);
    const normalized = pn && individualJid(pn);
    if (!normalized || !phoneFromJid(normalized) || session.abort.signal.aborted) continue;
    await identity(session.hints.enrich({ jid, altJid: jid === normalized ? undefined : normalized }), epoch);
  }
}
