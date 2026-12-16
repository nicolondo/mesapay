// Orden común del store y el panel dentro de cada transacción:
// WaConnection (si corresponde), avisos de identidad, historial, teléfono, claves, fila de
// ajustes del agente y seguimientos (876), resúmenes (878) o resubidas de adjuntos (877),
// WaChat, CRM y por último WaOutbox/WaMessage/WaMedia.
// Omitir los pasos innecesarios.
// Un chat se toma con lockChat. Para varios, bloquear el conjunto completo
// por id ANTES de escribir y limitar la escritura a los ids bloqueados.
// Una sentencia sobre un único hijo que no toma más bloqueos puede operar
// directamente. Todo lote de hijos comparte el bloqueo de su chat padre.
import { Prisma } from "@prisma/client";
import { phoneVariants } from "../phones";

type Tx = Prisma.TransactionClient;
type Id = { id: string };

// Antes de bloquear las filas en una exclusión masiva o alta de CRM,
// el panel debe reservar todos los avisos que va a necesitar de una vez.
export async function lockHistoryPurge(tx: Tx) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(873, 1)`;
}

// Serializa cada reserva global con su contador de PostgreSQL. No se
// mantiene el bloqueo durante llamadas externas ni durante el tecleo.
export async function lockFollowUps(tx: Tx) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(876, 1)`;
}

// Reserva de resúmenes por chat: tope diario y un solo reclamo a la vez.
// Va con los demás avisos, antes de WaChat. Nunca durante la llamada al modelo.
export async function lockSummaries(tx: Tx) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(878, 1)`;
}

// Baileys ya serializa las escrituras de claves en memoria. Proteger
// también los lotes frente a un borrado desde otra transacción.
export async function lockAuthKeys(tx: Tx) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(875, 1)`;
}

export async function lockCrmPhones(tx: Tx, ids: string[]) {
  const rows = await tx.waChat.findMany({
    where: { id: { in: ids }, phoneE164: { not: null } }, select: { phoneE164: true },
  });
  const keys = [...new Set(rows.map(row => phoneVariants(row.phoneE164!).sort()[0]))].sort();
  if (keys.length) await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtext(phone), 874)
    FROM unnest(${keys}::text[]) AS phones(phone) ORDER BY phone`;
}

export async function lockChatIds(tx: Tx, predicate: Prisma.Sql) {
  const rows = await tx.$queryRaw<Id[]>`
    SELECT c.id FROM "WaChat" c WHERE ${predicate} ORDER BY c.id FOR UPDATE OF c`;
  return rows.map(row => row.id);
}

// Barridos de cola entre varios chats. Un solo conjunto de padres evita
// invertir el orden al combinar chats pendientes y chats con envíos en vuelo.
export async function lockQueue(tx: Tx, pending: Prisma.Sql, extraChats = Prisma.sql`FALSE`) {
  const chatIds = await lockChatIds(tx, Prisma.sql`(${extraChats}) OR EXISTS (
    SELECT 1 FROM "WaOutbox" o WHERE o."chatId" = c.id AND (${pending})
  )`);
  if (!chatIds.length) return { chatIds, outboxIds: [] as string[] };
  const rows = await tx.$queryRaw<Id[]>`
    SELECT o.id FROM "WaOutbox" o WHERE o."chatId" = ANY(${chatIds}::text[]) AND (${pending})
    ORDER BY o.id FOR UPDATE OF o`;
  return { chatIds, outboxIds: rows.map(row => row.id) };
}

// Avisos de teléfono del CRM para una lista de números (p. ej. los de los
// contactos que se van a borrar), con la misma clave y el mismo orden que
// lockCrmPhones. Reservar todos en UNA llamada, antes de bloquear chats.
export async function lockPhoneNumbers(tx: Tx, phones: string[]) {
  const keys = [...new Set(phones.filter(phone => !!phone).map(phone => phoneVariants(phone).sort()[0]))].sort();
  if (keys.length) await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtext(phone), 874)
    FROM unnest(${keys}::text[]) AS phones(phone) ORDER BY phone`;
}
