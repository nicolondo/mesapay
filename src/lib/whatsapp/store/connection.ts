import { storeTransaction } from "./retry";
import { databaseNow } from "./clock";
import { lockAuthKeys, lockChatIds, lockQueue } from "./locks";
import { failUnlinkedPendingMedia } from "./media";
import { Prisma, type WaConnection } from "@prisma/client";
import { decrypt, encrypt } from "@/lib/crypto";
import { db } from "@/lib/db";

const id = "platform";

type SessionState = Pick<WaConnection, "status" | "desiredState" | "disconnectRequestedAt">;

export function sessionOpen(state: SessionState) {
  return state.status === "open" && state.desiredState === "connected" && !state.disconnectRequestedAt;
}

// El permiso del dueño sobrevive al transporte, nunca a una nueva
// vinculación. Un QR ya requiere su intervención y puede ser de otra cuenta.
export function sessionCanResume(state: SessionState & Pick<WaConnection, "lastError">) {
  if (state.desiredState !== "connected" || state.disconnectRequestedAt) return false;
  return state.status === "open" || state.status === "connecting" ||
    state.status === "error" && (state.lastError === "auth_failed" || state.lastError === "worker_failed" ||
      state.lastError === "network_retry");
}

async function stopAutomation(tx: Prisma.TransactionClient) {
  const { chatIds, outboxIds } = await lockQueue(tx, Prisma.sql`o.author = 'agent' AND (
    o.status IN ('queued', 'proposed') OR (o.status = 'sending' AND o."socketWriteAt" IS NULL)
  )`, Prisma.sql`c."agentState" IN ('pending', 'running')`);
  if (chatIds.length) await tx.waChat.updateMany({
    where: { id: { in: chatIds }, agentState: { in: ["pending", "running"] } },
    data: { agentState: "idle", replyDueAt: null, pendingSince: null, nextFollowUpAt: null, version: { increment: 1 } },
  });
  if (outboxIds.length) await tx.waOutbox.updateMany({
    where: { id: { in: outboxIds } }, data: { status: "cancelled", cancelReason: "manual" },
  });
}

async function ensureConnection(tx: Prisma.TransactionClient = db) {
  // Dos procesos pueden arrancar a la vez, incluso antes de la primera vinculación.
  await tx.waConnection.createMany({ data: [{ id }], skipDuplicates: true });
}

export async function readConnection() {
  await ensureConnection();
  const { qrEnc, displayNameEnc, ...state } = await db.waConnection.findUniqueOrThrow({ where: { id } });
  const valid = state.status === "pairing" && state.qrExpiresAt && state.qrExpiresAt > await databaseNow();
  return { ...state, displayName: displayNameEnc ? decrypt(displayNameEnc) : null, qr: valid && qrEnc ? decrypt(qrEnc) : null };
}

export type ConnectionChange = Partial<Pick<WaConnection,
  "status" | "desiredState" | "phoneE164" | "ownerUserId" | "agentEnabled"
  | "lastHeartbeatAt" | "lastError" | "connectedAt" | "historyRequestedAt"
>> & { displayName?: string | null; qr?: { value: string; expiresAt: Date } | null };

// Los errores son códigos de diagnóstico, nunca el contenido del evento.
// El panel puede incluir toda la acción en su transacción. El worker
// sigue pasando la época y debe acreditar el arriendo en cada escritura.
export async function writeConnection({ qr, displayName, ...data }: ConnectionChange,
  txOrEpoch?: Prisma.TransactionClient | number): Promise<WaConnection> {
  const epoch = typeof txOrEpoch === "number" ? txOrEpoch : undefined;
  const clear = qr === null || (data.status !== undefined && data.status !== "pairing");
  const change = {
    ...data,
    ...(epoch === undefined && data.desiredState === "connected" && data.status === "connecting"
      ? { authFailureCount: 0, authRetryAt: null } : {}),
    ...(epoch !== undefined && (data.status === "disconnected" || data.status === "logged_out")
      ? { disconnectRequestedAt: null } : {}),
    ...(displayName !== undefined ? { displayNameEnc: displayName === null ? null : encrypt(displayName) } : {}),
    ...(clear ? { qrEnc: null, qrExpiresAt: null }
      : qr ? { status: "pairing" as const, qrEnc: encrypt(qr.value), qrExpiresAt: qr.expiresAt } : {}),
  };
  const write = async (tx: Prisma.TransactionClient) => {
    if (epoch === undefined) await ensureConnection(tx);
    // El panel y el worker comprueban y modifican la misma fila bajo el
    // mismo bloqueo. Una apertura tardía no anula una orden de baja.
    const [state] = await tx.$queryRaw<WaConnection[]>`SELECT * FROM "WaConnection" WHERE id = ${id} FOR UPDATE`;
    if (!state || epoch !== undefined && !await lockActiveLease(tx, epoch)) throw new Error("WA_LEASE_LOST");
    if (state.disconnectRequestedAt && (data.desiredState === "connected" || data.agentEnabled))
      throw new Error("WA_DISCONNECT_PENDING");
    const next = { ...state, ...change };
    if (data.agentEnabled && (!sessionOpen(state) || !sessionOpen(next))) throw new Error("WA_CONNECTION_NOT_OPEN");
    const updated = await tx.waConnection.update({ where: { id },
      data: sessionCanResume(next) ? change : { ...change, agentEnabled: false } });
    if (data.agentEnabled === false || state.agentEnabled && !updated.agentEnabled) await stopAutomation(tx);
    // Una desvinculación apaga el agente. Al encenderlo, incluso después
    // de vincular de nuevo, esperar un intervalo completo. Una reconexión
    // transitoria conserva el permiso y no mueve el inicio del silencio.
    if (!state.agentEnabled && updated.agentEnabled) {
      const ids = await lockChatIds(tx, Prisma.sql`c."agentMode" = 'support'`);
      if (ids.length) await tx.waChat.updateMany({ where: { id: { in: ids } },
        data: { followUpAnchorAt: await databaseNow(tx), nextFollowUpAt: null } });
    }
    return updated;
  };
  return typeof txOrEpoch === "object" ? write(txOrEpoch) : storeTransaction(write);
}

function checkTtl(ttlMs: number) {
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new RangeError("WA_LEASE_TTL");
}

// Usar el reloj de PostgreSQL incluso cuando los procesos discrepan en la hora.
// Renovar no cambia de época. Una nueva adquisición siempre la incrementa.
export async function acquire(owner: string, ttlMs = 30_000): Promise<number | null> {
  checkTtl(ttlMs);
  await ensureConnection();
  const [lease] = await db.$queryRaw<{ leaseEpoch: number }[]>`
    UPDATE "WaConnection"
       SET "leaseOwner" = ${owner}, "leaseEpoch" = "leaseEpoch" + 1,
           -- El socket del titular vencido no pertenece a la nueva época.
           status = CASE WHEN "leaseOwner" IS NOT NULL AND status = 'open' THEN 'connecting' ELSE status END,
           "leaseExpiresAt" = (clock_timestamp() AT TIME ZONE 'UTC') + ${ttlMs} * interval '1 millisecond',
           "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
     WHERE id = ${id} AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= clock_timestamp() AT TIME ZONE 'UTC')
     RETURNING "leaseEpoch"`;
  return lease?.leaseEpoch ?? null;
}

export async function renew(owner: string, epoch: number, ttlMs = 30_000) {
  checkTtl(ttlMs);
  return await db.$executeRaw`
    UPDATE "WaConnection"
       SET "leaseExpiresAt" = (clock_timestamp() AT TIME ZONE 'UTC') + ${ttlMs} * interval '1 millisecond',
           "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
     WHERE id = ${id} AND "leaseOwner" = ${owner} AND "leaseEpoch" = ${epoch}
       AND "leaseExpiresAt" > clock_timestamp() AT TIME ZONE 'UTC'` === 1;
}

export async function release(owner: string, epoch: number) {
  const result = await db.waConnection.updateMany({
    where: { id, leaseOwner: owner, leaseEpoch: epoch },
    data: { leaseOwner: null, leaseExpiresAt: null },
  });
  return result.count === 1;
}

// Liberar un arriendo por sí solo no acredita el cierre del socket. Al
// parar el worker sí hay que publicar el cierre sin borrar la sesión.
export async function releaseClosedSocket(owner: string, epoch: number) {
  return storeTransaction(async tx => {
    const [state] = await tx.$queryRaw<WaConnection[]>`SELECT * FROM "WaConnection"
      WHERE id = ${id} AND "leaseOwner" = ${owner} AND "leaseEpoch" = ${epoch} FOR UPDATE`;
    if (!state) return false;
    const closing = state.status === "open" || state.status === "pairing";
    await tx.waConnection.update({ where: { id }, data: {
      leaseOwner: null, leaseExpiresAt: null,
      ...(closing ? { status: state.desiredState === "connected" ? "connecting" : "disconnected",
        qrEnc: null, qrExpiresAt: null } : {}),
    } });
    return true;
  });
}

// Mantener el bloqueo hasta el commit de la operación de cola. Las lecturas
// concurrentes son compatibles, pero un relevo no puede adelantar al reclamo.
export async function lockActiveLease(tx: Prisma.TransactionClient, epoch: number) {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "WaConnection"
     WHERE id = ${id} AND "leaseEpoch" = ${epoch} AND "leaseOwner" IS NOT NULL
       AND "leaseExpiresAt" > clock_timestamp() AT TIME ZONE 'UTC' FOR SHARE`;
  return rows.length === 1;
}

// Para acciones sin transacción (abrir el socket, consultar el estado).
// El reloj de la instancia de Node puede diferir del de PostgreSQL.
export async function activeConnection(epoch: number) {
  const [state] = await db.$queryRaw<WaConnection[]>`
    SELECT * FROM "WaConnection"
     WHERE id = ${id} AND "leaseEpoch" = ${epoch} AND "leaseOwner" IS NOT NULL
       AND "leaseExpiresAt" > clock_timestamp() AT TIME ZONE 'UTC'`;
  return state;
}

// El panel no revoca por su cuenta una sesión con socket activo. El bloqueo
// exclusivo delimita la orden respecto de acquire/renew y escrituras de claves.
export async function requestDisconnect(): Promise<"requested" | "disconnected"> {
  await ensureConnection();
  return storeTransaction(async tx => {
    const [state] = await tx.$queryRaw<WaConnection[]>`SELECT * FROM "WaConnection" WHERE id = ${id} FOR UPDATE`;
    const now = await databaseNow(tx);
    if (state.status === "disconnected" && state.desiredState === "disconnected" && !state.disconnectRequestedAt &&
        !await tx.waAuthKey.findFirst({ select: { type: true } })) {
      if (state.agentEnabled) {
        await tx.waConnection.update({ where: { id }, data: { agentEnabled: false } });
        await stopAutomation(tx);
      }
      return "disconnected";
    }
    const active = state.leaseOwner && state.leaseExpiresAt && state.leaseExpiresAt > now;
    if (!active) await lockAuthKeys(tx);
    await stopAutomation(tx);
    const order = { desiredState: "disconnected", agentEnabled: false, qrEnc: null, qrExpiresAt: null } as const;
    if (active) {
      await tx.waConnection.update({ where: { id }, data: { ...order, disconnectRequestedAt: now } });
      return "requested";
    }
    // Tomar una época bajo el bloqueo y liberarla en la misma transacción.
    await tx.waConnection.update({ where: { id }, data: {
      ...order, leaseEpoch: { increment: 1 }, leaseOwner: "disconnect", leaseExpiresAt: new Date(now.getTime() + 30_000),
    } });
    await tx.waAuthKey.deleteMany();
    await failUnlinkedPendingMedia(tx);
    await tx.waConnection.update({ where: { id }, data: {
      status: "disconnected", disconnectRequestedAt: null, leaseOwner: null, leaseExpiresAt: null, phoneE164: null, displayNameEnc: null,
      connectedAt: null, lastError: state.connectedAt ? "logout_failed" : null,
    } });
    return "disconnected";
  });
}

// El proceso y su arriendo pueden desaparecer. El límite de intentos no.
// Sólo el titular puede cargar un fallo o declarar estable la sesión.
export async function authFailure(epoch: number) {
  await storeTransaction(async tx => {
    const [failure] = await tx.$queryRaw<{ authFailureCount: number }[]>`
      UPDATE "WaConnection" SET "authFailureCount" = "authFailureCount" + 1,
        "authRetryAt" = CASE WHEN "authFailureCount" < 4 THEN (clock_timestamp() AT TIME ZONE 'UTC')
          + interval '10 seconds' * power(3, "authFailureCount") END,
        status = 'error', "agentEnabled" = "agentEnabled" AND "authFailureCount" < 4,
        "lastError" = CASE WHEN "authFailureCount" >= 4 THEN 'auth_retry_exhausted'
          ELSE 'auth_failed' END::"WaConnectionError", "qrEnc" = NULL, "qrExpiresAt" = NULL,
        "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
      WHERE id = ${id} AND "leaseEpoch" = ${epoch} AND "leaseOwner" IS NOT NULL
        AND "leaseExpiresAt" > clock_timestamp() AT TIME ZONE 'UTC'
      RETURNING "authFailureCount"`;
    if (!failure) throw new Error("WA_LEASE_LOST");
    if (failure.authFailureCount >= 5) await stopAutomation(tx);
  });
}

export async function confirmStableAuth(epoch: number) {
  await db.$executeRaw`
    UPDATE "WaConnection" SET "authFailureCount" = 0, "authRetryAt" = NULL,
      "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
    WHERE id = ${id} AND "leaseEpoch" = ${epoch} AND "leaseOwner" IS NOT NULL
      AND "leaseExpiresAt" > clock_timestamp() AT TIME ZONE 'UTC' AND status = 'open'
      AND "authFailureCount" > 0 AND "connectedAt" <= (clock_timestamp() AT TIME ZONE 'UTC') - interval '30 seconds'`;
}
