import { Prisma } from "@prisma/client";
import { lockChatIds, lockPhoneNumbers } from "@/lib/whatsapp/store/locks";
import { storeTransaction } from "@/lib/whatsapp/store/retry";

// Borrar un lead o un contacto pone en NULL WaChat.leadId/contactId
// (ON DELETE SET NULL). WhatsApp bloquea siempre el chat ANTES que el CRM
// (orden canónico de src/lib/whatsapp/store/locks.ts); si el borrado tocara
// el CRM primero y los chats después, el orden se invertiría (40P01).
//
// Orden: los avisos de teléfono (874) de los chats ya enlazados Y de los
// contactos que se borran —un chat aún sin enlazar con ese número podría
// enlazarse en este momento contra el lead que desaparece—, todos en una
// sola llamada ordenada; luego los chats enlazados por id y por último el
// borrado. La transacción entera se repite ante 40P01/40001.

type Tx = Prisma.TransactionClient;

async function lockBeforeDelete(tx: Tx, chats: Prisma.Sql, contactPhones: Prisma.Sql) {
  const linked = await tx.$queryRaw<{ phone: string | null }[]>`SELECT c."phoneE164" AS phone FROM "WaChat" c WHERE ${chats}`;
  const contacts = await tx.$queryRaw<{ phone: string | null }[]>`SELECT phone FROM "CrmContact" WHERE ${contactPhones}`;
  await lockPhoneNumbers(tx, [...linked, ...contacts].flatMap(row => row.phone ? [row.phone] : []));
  await lockChatIds(tx, chats);
}

/** Borra un lead (y en cascada sus contactos, actividades y citas). */
export function deleteLeadLockingChats(leadId: string) {
  return storeTransaction(async tx => {
    await lockBeforeDelete(tx,
      Prisma.sql`c."leadId" = ${leadId} OR c."contactId" IN (SELECT id FROM "CrmContact" WHERE "leadId" = ${leadId})`,
      Prisma.sql`"leadId" = ${leadId}`);
    await tx.crmLead.delete({ where: { id: leadId } });
  });
}

/** Borra un contacto. */
export function deleteContactLockingChats(contactId: string) {
  return storeTransaction(async tx => {
    await lockBeforeDelete(tx, Prisma.sql`c."contactId" = ${contactId}`, Prisma.sql`id = ${contactId}`);
    await tx.crmContact.delete({ where: { id: contactId } });
  });
}
