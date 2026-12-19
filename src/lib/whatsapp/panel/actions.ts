import { Prisma, type WaAgentMode, type WaChat } from "@prisma/client";
import { decrypt } from "@/lib/crypto";
import { db } from "@/lib/db";
import { ensureLeadForChat } from "../crm";
import { clearIdentityConflict, excludeChat, includeChat, lockChat } from "../store/chats";
import { lockChatIds, lockCrmPhones, lockHistoryPurge } from "../store/locks";
import { enqueue } from "../store/outbox";
import { storeTransaction } from "../store/retry";
import { canResume } from "./chatFilters";
import { PanelError, rethrowStoreError, storeErrorCode } from "./errors";
import { allowContactTransition, enqueueOwnerText, resumeTransition } from "./storeCompat";

export const BULK_LIMIT = 500;
export const MAX_TEXT = 4096;

type Tx = Prisma.TransactionClient;

const optedOut = (chat: Pick<WaChat, "agentState" | "optedOutAt">) => chat.agentState === "opted_out" || chat.optedOutAt !== null;

async function findChat(chatId: string) {
  const chat = await db.waChat.findFirst({ where: { id: chatId, kind: "individual" } });
  if (!chat) throw new PanelError("not_found");
  return chat;
}

/**
 * lockChat dentro de una transacción reintentable: sólo «no existe» se
 * traduce a 404. Un abrazo mortal o un fallo de serialización tienen que
 * llegar intactos a storeTransaction para que repita la transacción.
 */
async function lockPanelChat(tx: Tx, chatId: string) {
  try {
    return await lockChat(tx, chatId);
  } catch (error) {
    if (storeErrorCode(error) === "not_found") throw new PanelError("not_found");
    throw error;
  }
}

// Lo que el agente tenía sin enviar en esos chats. Lo que escribió el dueño no se toca.
// Salir de venta invalida los contactos de venta sin enviar (propuestos o en cola).
function cancelSalesFollowUps(tx: Tx, chatIds: string[]) {
  return tx.waOutbox.updateMany({
    where: { chatId: { in: chatIds }, status: { in: ["proposed", "queued"] }, socketWriteAt: null,
      agentRun: { trigger: "followup", mode: "sales" } },
    data: { status: "cancelled", cancelReason: "owner_panel" },
  });
}

function cancelAgentOutbox(tx: Tx, chatIds: string[]) {
  return tx.waOutbox.updateMany({
    where: { chatId: { in: chatIds }, author: "agent", status: { in: ["proposed", "queued", "sending"] }, socketWriteAt: null },
    data: { status: "cancelled", cancelReason: "owner_panel" },
  });
}

/**
 * Cambia el modo de un chat bajo bloqueo de fila: versión, exclusión y
 * «no contactar» se comprueban sobre el estado bloqueado, y apagar el agente
 * cancela lo suyo en la MISMA transacción. Orden canónico (store/locks.ts):
 * aviso del teléfono para el CRM si se enciende, luego el chat y por último
 * sus envíos. La transacción entera se repite ante 40P01/40001.
 */
export async function setChatMode(chatId: string, version: number, mode: WaAgentMode) {
  return storeTransaction(async tx => {
    if (mode !== "off") await lockCrmPhones(tx, [chatId]);
    const chat = await lockPanelChat(tx, chatId);
    if (chat.kind !== "individual") throw new PanelError("not_found");
    if (chat.version !== version) throw new PanelError("version_conflict");
    if (chat.storage === "excluded") throw new PanelError("chat_unavailable");
    if (mode !== "off" && optedOut(chat)) throw new PanelError("opted_out");
    // El agente sólo responde chats con número (agent/run.ts): sin él quedaría encendido sin atenderlo.
    if (mode !== "off" && !chat.phoneE164) throw new PanelError("no_phone");
    await tx.waChat.update({
      where: { id: chatId },
      data: mode === "off"
        ? {
          agentMode: "off", pendingSince: null, replyDueAt: null, nextFollowUpAt: null, version: { increment: 1 },
          ...(chat.agentState === "pending" || chat.agentState === "running" ? { agentState: "idle" } : {}),
        }
        : { agentMode: mode, version: { increment: 1 } },
    });
    if (mode === "off") await cancelAgentOutbox(tx, [chatId]);
    else if (chat.agentMode === "sales" && mode !== "sales") await cancelSalesFollowUps(tx, [chatId]);
    // Como transitionChat del almacén: con el agente encendido, el chat tiene prospecto.
    else await ensureLeadForChat(chatId, tx);
    return { from: chat.agentMode, to: mode };
  });
}

export async function resumeChat(chatId: string, version: number) {
  const chat = await findChat(chatId);
  // «No contactar» tiene su propia acción explícita: reanudar no lo levanta.
  if (optedOut(chat) || !canResume(chat)) throw new PanelError("invalid");
  if (!await resumeTransition(chatId, version)) throw new PanelError("version_conflict");
  return { from: chat.agentState };
}

/** «Permitir contactar de nuevo»: levanta el «no contactar» con el agente APAGADO. */
export async function allowContact(chatId: string, version: number) {
  const chat = await findChat(chatId);
  if (chat.storage === "excluded" || !optedOut(chat)) throw new PanelError("invalid");
  // El almacén apaga el modo y cancela lo del agente en la misma transacción.
  if (!await allowContactTransition(chatId, version)) throw new PanelError("version_conflict");
}

/** «Marcar como revisado» el aviso de que el número cambió de identidad. */
export async function reviewIdentity(chatId: string, version: number) {
  const chat = await findChat(chatId);
  // Un chat excluido no guarda nada ni lo atiende el agente: no hay qué revisar.
  if (chat.storage === "excluded") throw new PanelError("chat_unavailable");
  if (!chat.identityConflictAt) throw new PanelError("invalid");
  if (!await clearIdentityConflict(chatId, version)) throw new PanelError("version_conflict");
}

// El chat puede desaparecer entre la lectura y la escritura (fusión de un
// alias LID con su número): eso es un 404, no un error del servidor.
const gone = (error: unknown) =>
  storeErrorCode(error) === "not_found" || error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025";

export async function excludeOne(chatId: string) {
  await findChat(chatId);
  try {
    await excludeChat(chatId);
  } catch (error) {
    if (gone(error)) throw new PanelError("not_found");
    rethrowStoreError(error);
  }
}

export async function includeOne(chatId: string) {
  const chat = await findChat(chatId);
  if (chat.storage === "full") return;
  try {
    await includeChat(chatId);
  } catch (error) {
    if (gone(error)) throw new PanelError("not_found");
    throw error;
  }
}

export type BulkAction = "sales" | "support" | "off" | "exclude";
/** noPhone: de los omitidos, cuántos no tienen aún número (el agente no puede atenderlos). */
export type BulkResult = { requested: number; updated: number; skipped: number; noPhone?: number };

/**
 * Acción masiva. La elegibilidad (individual, incluido y, para encender el
 * agente, sin «no contactar») va en el WHERE de la propia escritura, con las
 * filas bloqueadas en orden: una exclusión o un opt-out concurrentes ganan
 * siempre. Los recuentos son los de la escritura. Cada cambio incrementa la
 * versión del chat.
 */
export async function bulkChats(ids: string[], action: BulkAction): Promise<BulkResult> {
  const unique = [...new Set(ids)];
  if (!unique.length || unique.length > BULK_LIMIT) throw new PanelError("invalid");

  if (action === "exclude") {
    // Todo o nada. Orden canónico: aviso del borrado de historial, luego el
    // conjunto de chats por id; sólo se excluyen los bloqueados y elegibles.
    const updated = await storeTransaction(async tx => {
      await lockHistoryPurge(tx);
      const locked = await lockChatIds(tx, Prisma.sql`c.id = ANY(${unique}::text[]) AND c.kind = 'individual' AND c.storage = 'full'`);
      for (const id of locked) await excludeChat(id, tx);
      return locked.length;
    }, { timeout: 60_000 });
    return { requested: unique.length, updated, skipped: unique.length - updated };
  }

  const changed = await storeTransaction(async tx => {
    // Orden canónico: avisos de teléfono del CRM (si se enciende), el
    // conjunto de chats por id y, al final, sus envíos. La escritura se
    // limita a los ids bloqueados.
    if (action !== "off") await lockCrmPhones(tx, unique);
    const locked = await lockChatIds(tx, Prisma.sql`c.id = ANY(${unique}::text[])`);
    if (!locked.length) return { updated: 0, noPhone: 0 };
    const noPhone = action === "off" ? 0 : await tx.waChat.count({
      where: { id: { in: locked }, kind: "individual", storage: "full", phoneE164: null },
    });
    const rows = action === "off"
      ? await tx.$queryRaw<{ id: string }[]>`
          UPDATE "WaChat" SET "agentMode" = 'off', "pendingSince" = NULL, "replyDueAt" = NULL, "nextFollowUpAt" = NULL,
            "agentState" = CASE WHEN "agentState" IN ('pending', 'running') THEN 'idle'::"WaAgentState" ELSE "agentState" END,
            version = version + 1, "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
          WHERE id = ANY(${locked}::text[]) AND kind = 'individual' AND storage = 'full'
          RETURNING id`
      : await tx.$queryRaw<{ id: string }[]>`
          UPDATE "WaChat" SET "agentMode" = ${action}::"WaAgentMode",
            version = version + 1, "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
          WHERE id = ANY(${locked}::text[]) AND kind = 'individual' AND storage = 'full'
            AND "agentState" <> 'opted_out' AND "optedOutAt" IS NULL AND "phoneE164" IS NOT NULL
          RETURNING id`;
    const updated = rows.map(row => row.id).sort();
    if (updated.length && action === "off") await cancelAgentOutbox(tx, updated);
    else if (updated.length && action !== "sales") await cancelSalesFollowUps(tx, updated);
    if (action !== "off") for (const id of updated) await ensureLeadForChat(id, tx);
    return { updated: updated.length, noPhone };
  }, { timeout: 30_000 });
  return { requested: unique.length, updated: changed.updated, skipped: unique.length - changed.updated,
    ...(changed.noPhone ? { noPhone: changed.noPhone } : {}) };
}

/** Envío del dueño desde el panel. Idempotente por la clave del cliente. */
export async function sendFromPanel(chatId: string, idempotencyKey: string, text: string) {
  await findChat(chatId);
  try {
    // enqueue del almacén ya repite su transacción ante 40P01/40001.
    const { row, conflict } = await enqueueOwnerText(chatId, idempotencyKey, text);
    if (conflict) throw new PanelError("key_conflict");
    return { id: row.id, status: row.status, createdAt: row.createdAt.toISOString() };
  } catch (error) {
    if (error instanceof PanelError) throw error;
    rethrowStoreError(error);
  }
}

const RETRYABLE = ["failed", "uncertain"] as const;

/**
 * Reintento explícito de un envío fallido o incierto. Todo ocurre en UNA
 * transacción con el chat bloqueado: comprobar la clave, cancelar el
 * original como reemplazado y encolar con `enqueue` del almacén (id de
 * WhatsApp, pausa del agente, invariantes). Dos peticiones simultáneas con
 * la misma clave se ordenan en el bloqueo y reciben el mismo envío; si algo
 * falla, el rollback deja el original intacto. La clave de OTRO mensaje es
 * un conflicto. Nunca se reenvía solo.
 */
export async function retrySend(chatId: string, outboxId: string, idempotencyKey: string) {
  try {
    return await storeTransaction(async tx => {
      const chat = await lockPanelChat(tx, chatId);
      if (chat.kind !== "individual") throw new PanelError("not_found");
      if (chat.storage === "excluded") throw new PanelError("chat_unavailable");
      const original = await tx.waOutbox.findFirst({ where: { id: outboxId, chatId, textEnc: { not: null } } });
      if (!original?.textEnc) throw new PanelError("not_retryable");
      const text = decrypt(original.textEnc);

      const existing = await tx.waOutbox.findUnique({ where: { idempotencyKey } });
      if (existing) {
        if (existing.chatId !== chatId || existing.id === original.id || !existing.textEnc || decrypt(existing.textEnc) !== text) {
          throw new PanelError("key_conflict");
        }
        return { id: existing.id, status: existing.status, createdAt: existing.createdAt.toISOString() };
      }
      if (!(RETRYABLE as readonly string[]).includes(original.status)) throw new PanelError("not_retryable");
      await tx.waOutbox.update({ where: { id: original.id }, data: { status: "cancelled", cancelReason: "superseded" } });
      const row = await enqueue({ chatId, idempotencyKey, author: "owner_panel", text }, tx);
      if (row.conflict) throw new PanelError("key_conflict");
      return { id: row.id, status: row.status, createdAt: row.createdAt.toISOString() };
    });
  } catch (error) {
    if (error instanceof PanelError) throw error;
    rethrowStoreError(error);
  }
}
