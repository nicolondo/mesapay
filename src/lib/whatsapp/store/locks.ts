// REGLA DE ORDEN TOTAL de candados en cada transacción del store, el worker y el panel.
// Se toman siempre en esta secuencia, omitiendo los pasos innecesarios:
//   1. WaConnection (arriendo FOR SHARE o la fila FOR UPDATE).
//   2. Avisos de PostgreSQL: identidad (872), historial (873), teléfonos del CRM (874,
//      cada número en orden), claves (875); luego la fila de WaAgentSettings (FOR SHARE o
//      FOR UPDATE) y los avisos 876 (seguimientos), 877 (resubidas) y 878 (resúmenes).
//   3. WaChat: UNA sola sentencia por transacción, en orden de id ascendente (lockChat para
//      uno, lockChatIds/lockQueue para varios). Después, ninguna sentencia vuelve a
//      seleccionar ni bloquear otros chats: todo barrido o escritura posterior se limita
//      a los ids ya bloqueados (parámetro `within`). Volver a elegir padres en otra
//      instantánea invierte el orden frente a otra transacción que espera chats (40P01).
//      Excepciones permitidas: SKIP LOCKED (nunca espera) y repetir un chat ya retenido.
//   4. CRM (leads, contactos, actividades).
//   5. Hijos: WaOutbox, WaMessage, WaMedia, WaSummaryRun.
// SERIALIZACIÓN: las operaciones que trasladan resúmenes, propuestas o pertenencia entre
// chats (hoy sólo la fusión de alias en resolveChat) toman la fila de WaAgentSettings FOR
// SHARE en el paso 2, antes de cualquier chat. Guardar ajustes la toma FOR UPDATE. Así no
// se solapan nunca y la única selección del panel contiene el conjunto completo: nadie
// puede añadirle miembros mientras la retiene (escribir un resumen, abrir un trabajo de
// resumen o encolar un seguimiento también exigen esa fila o el aviso 876; un chat que
// cambia a soporte lo ancla el disparador wa_anchor_follow_up).
// Una sentencia sobre un único hijo que no toma más candados puede ir sola en su
// transacción; también un barrido de hijos sin padres que no toma otro candado (limpieza
// de trabajos de resumen vencidos, que usa SKIP LOCKED y nunca espera). Todo barrido de
// varias filas hijas de WaSummaryRun las bloquea en orden de id (dropSummaries y el disparador
// wa_summary_runs_allowed, que actúa tras el chat ya bloqueado; en una transacción que cambia
// varios chats, chat a chat). Las lecturas sin candado no cuentan; settings(tx)
// crea la fila que falte con ON CONFLICT DO NOTHING, que nunca espera por una fila existente.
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
export async function lockQueue(tx: Tx, pending: Prisma.Sql, extraChats = Prisma.sql`FALSE`, within?: string[]) {
  const chatIds = await lockChatIds(tx, Prisma.sql`(${within ? Prisma.sql`c.id = ANY(${within}::text[])` : Prisma.sql`TRUE`}) AND ((${extraChats}) OR EXISTS (
    SELECT 1 FROM "WaOutbox" o WHERE o."chatId" = c.id AND (${pending})
  ))`);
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
