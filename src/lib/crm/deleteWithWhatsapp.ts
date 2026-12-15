import { Prisma } from "@prisma/client";
import { lockChatIds, lockCrmPhones } from "@/lib/whatsapp/store/locks";
import { storeTransaction } from "@/lib/whatsapp/store/retry";

// Borrar un lead o un contacto pone en NULL WaChat.leadId/contactId
// (ON DELETE SET NULL). WhatsApp bloquea siempre el chat ANTES que el CRM
// (orden canónico de src/lib/whatsapp/store/locks.ts); si el borrado tocara
// el CRM primero y los chats después, el orden se invertiría (40P01).
// Por eso: avisos de teléfono, luego los chats relacionados por id y sólo
// después el borrado. La transacción entera se repite ante 40P01/40001.

type Tx = Prisma.TransactionClient;

async function lockChats(tx: Tx, predicate: Prisma.Sql) {
  const candidates = await tx.$queryRaw<{ id: string }[]>`SELECT c.id FROM "WaChat" c WHERE ${predicate}`;
  if (!candidates.length) return;
  // Mismo aviso que toma WhatsApp al enlazar el chat con el CRM.
  await lockCrmPhones(tx, candidates.map(row => row.id));
  await lockChatIds(tx, predicate);
}

/** Borra un lead (y en cascada sus contactos, actividades y citas). */
export function deleteLeadLockingChats(leadId: string) {
  return storeTransaction(async tx => {
    await lockChats(tx, Prisma.sql`c."leadId" = ${leadId}
      OR c."contactId" IN (SELECT id FROM "CrmContact" WHERE "leadId" = ${leadId})`);
    await tx.crmLead.delete({ where: { id: leadId } });
  });
}

/** Borra un contacto. */
export function deleteContactLockingChats(contactId: string) {
  return storeTransaction(async tx => {
    await lockChats(tx, Prisma.sql`c."contactId" = ${contactId}`);
    await tx.crmContact.delete({ where: { id: contactId } });
  });
}
