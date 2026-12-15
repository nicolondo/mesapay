import { lockCrmPhones } from "./store/locks";
import { PhoneLockConflict, storeTransaction } from "./store/retry";
import { autoNameHash } from "./autoName";
import { phoneVariants } from "./phones";
import type { Prisma, WaChat } from "@prisma/client";
import { CALLING_CODES } from "@/lib/crm/phone";
import { decrypt } from "@/lib/crypto";
import { ownerText } from "./ownerText";

type Tx = Prisma.TransactionClient;
type Link = { leadId: string; contactId: string; userId: string };
const sessionMs = 6 * 3600_000;

// El llamador serializa con recordMessage, exclusión y fusión mediante
// FOR UPDATE. Un LID sin número espera al mapeo, nunca se trata como teléfono.
async function link(tx: Tx, chat: WaChat): Promise<Link | null> {
  if (chat.agentMode === "off" || chat.storage !== "full" || chat.kind !== "individual" ||
      chat.identityConflictAt || !chat.phoneE164) return null;
  const state = await tx.waConnection.findUnique({
    where: { id: "platform" }, select: { owner: { select: { id: true, role: true } } },
  });
  if (state?.owner?.role !== "platform_admin") return null;
  const userId = state.owner.id;
  const phone = chat.phoneE164;
  const variants = phoneVariants(phone);
  // La identidad pudo completarse entre la lectura del teléfono y el
  // bloqueo del chat. Si el aviso nuevo no está libre, no esperar al revés.
  const [phoneLock] = await tx.$queryRaw<{ held: boolean }[]>`
    SELECT pg_try_advisory_xact_lock(hashtext(${[...variants].sort()[0]}), 874) AS held`;
  if (!phoneLock.held) throw new PhoneLockConflict();
  const lookup = (number: string) => tx.crmContact.findFirst({
    where: { phone: number, ...(chat.leadId ? { leadId: chat.leadId } : {}) },
    orderBy: [{ isPrimary: "desc" }, { id: "asc" }],
    select: { id: true, leadId: true },
  });
  let contact = await lookup(phone);
  if (!contact && variants[1]) contact = await lookup(variants[1]);
  if (!contact) {
    // Un vínculo manual incompatible requiere revisión del dueño.
    if (chat.leadId || chat.contactId) return null;
    const name = (chat.pushNameEnc && decrypt(chat.pushNameEnc).trim().replace(/\p{Cc}/gu, "").slice(0, 200)) || phone;
    const countryCode = Object.entries(CALLING_CODES).find(([, prefix]) => phone.startsWith("+" + prefix))?.[0] ?? "CO";
    contact = await tx.crmContact.create({
      data: { name, phone, isPrimary: true, lead: { create: {
        name, waAutoNameHash: autoNameHash(name), countryCode, createdVia: "whatsapp", stage: "nuevo",
        assignedToUserId: userId, createdByUserId: userId,
      } } }, select: { id: true, leadId: true },
    });
  }
  const { leadId, id: contactId } = contact;
  if (chat.leadId !== leadId || chat.contactId !== contactId) {
    await tx.waChat.update({ where: { id: chat.id }, data: { leadId, contactId } });
  }
  return { leadId, contactId, userId };
}

export function ensureLeadForChat(chatId: string, tx?: Tx): Promise<Link | null> {
  const ensure = async (client: Tx) => {
    if (!tx) await lockCrmPhones(client, [chatId]);
    const [chat] = await client.$queryRaw<WaChat[]>`SELECT * FROM "WaChat" WHERE id = ${chatId} FOR UPDATE`;
    return chat ? link(client, chat) : null;
  };
  return tx ? ensure(tx) : storeTransaction(ensure);
}

type Session = { chatId: string; from: string; to: string; inbound: number; outbound: number };

// Sólo para inserciones nuevas en vivo bajo el bloqueo del chat. El historial
// del dueño nunca genera actividad comercial retroactiva.
export async function recordCrmActivity(tx: Tx, chat: WaChat, sentAt: Date, fromMe: boolean) {
  const target = await link(tx, chat);
  if (!target) return;
  const { leadId, userId } = target;
  const at = sentAt.getTime();
  const from = new Date(at - sessionMs).toISOString();
  const to = new Date(at + sessionMs).toISOString();
  // Un mensaje retrasado puede unir dos intervalos. Conservar la primera fila.
  const rows = await tx.crmActivity.findMany({
    where: { leadId, userId, type: "whatsapp", AND: [
      { meta: { path: ["chatId"], equals: chat.id } },
      { meta: { path: ["from"], lt: to } },
      { meta: { path: ["to"], gt: from } },
    ] },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true, meta: true },
  });
  const meta: Session = { chatId: chat.id, from: sentAt.toISOString(), to: sentAt.toISOString(),
    inbound: fromMe ? 0 : 1, outbound: fromMe ? 1 : 0 };
  for (const row of rows) {
    const existing = row.meta as Session;
    if (existing.from < meta.from) meta.from = existing.from;
    if (existing.to > meta.to) meta.to = existing.to;
    meta.inbound += existing.inbound;
    meta.outbound += existing.outbound;
  }
  const content = ownerText("session", { count: meta.inbound + meta.outbound });
  if (rows.length) {
    await tx.crmActivity.update({ where: { id: rows[0].id }, data: { meta, content } });
    if (rows.length > 1) await tx.crmActivity.deleteMany({ where: { id: { in: rows.slice(1).map(r => r.id) } } });
  } else {
    await tx.crmActivity.create({ data: { leadId, userId, type: "whatsapp", content, meta, createdAt: sentAt } });
  }
  await tx.crmLead.updateMany({
    where: { id: leadId, OR: [{ lastActivityAt: null }, { lastActivityAt: { lt: sentAt } }] },
    data: { lastActivityAt: sentAt },
  });
}
