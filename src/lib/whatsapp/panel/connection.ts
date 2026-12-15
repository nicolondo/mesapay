import QRCode from "qrcode";
import type { WaConnectionError } from "@prisma/client";
import { db } from "@/lib/db";
import { readConnection, requestDisconnect, writeConnection } from "../store/connection";
import { storeTransaction } from "../store/retry";
import { deriveConnectionState, HEARTBEAT_STALE_MS, type PanelConnectionState } from "./connectionState";
import { PanelError, rethrowStoreError } from "./errors";

export type ConnectionView = {
  state: PanelConnectionState;
  phoneE164: string | null;
  displayName: string | null;
  /** Último código de diagnóstico del servicio, en cualquier estado. */
  errorCode: WaConnectionError | null;
  connectedAt: string | null;
  lastHeartbeatAt: string | null;
  qrSvg: string | null;
  qrExpiresAt: string | null;
  hasOwner: boolean;
  agentEnabled: boolean;
  /** Bloques de mensajes que el servicio no pudo leer (aviso, no detiene nada). */
  failedBatchCount: number;
  /** Próximo reintento automático tras un fallo de autenticación. */
  authRetryAt: string | null;
};

const iso = (date: Date | null) => date?.toISOString() ?? null;

export async function connectionView(now = new Date()): Promise<ConnectionView> {
  const connection = await readConnection();
  const state = deriveConnectionState(connection, now);
  // El QR sólo existe mientras se vincula y nunca sale como texto plano.
  const qrSvg = state === "pairing" && connection.qr
    ? await QRCode.toString(connection.qr, { type: "svg", margin: 1, errorCorrectionLevel: "L" })
    : null;
  return {
    state,
    phoneE164: connection.phoneE164,
    displayName: connection.displayName,
    errorCode: connection.lastError,
    connectedAt: iso(connection.connectedAt),
    lastHeartbeatAt: iso(connection.lastHeartbeatAt),
    qrSvg,
    qrExpiresAt: qrSvg ? iso(connection.qrExpiresAt) : null,
    hasOwner: connection.ownerUserId !== null,
    agentEnabled: connection.agentEnabled,
    failedBatchCount: connection.failedBatchCount,
    authRetryAt: state === "error" && connection.lastError === "auth_failed" ? iso(connection.authRetryAt) : null,
  };
}

/**
 * Vincular o reintentar, con la fila de conexión bloqueada:
 * - El primer platform_admin que lo pide queda como dueño del buzón.
 * - Con una baja pendiente se rechaza: hay que esperar a que termine.
 * - Si el servicio ya está conectado, mostrando un QR o conectando (con
 *   latido vigente según el reloj de PostgreSQL), no cambia nada: una pestaña
 *   vieja no puede degradar la sesión ni borrar el QR vigente.
 * - Desde desconectado, sesión cerrada, error o servicio caído, pide conectar
 *   con `writeConnection(…, tx)` del almacén en la misma transacción.
 */
export async function requestLink(userId: string): Promise<"requested" | "unchanged"> {
  await readConnection();
  try {
    return await storeTransaction(async tx => {
      const [row] = await tx.$queryRaw<{ ownerUserId: string | null; disconnectRequestedAt: Date | null; active: boolean }[]>`
        SELECT "ownerUserId", "disconnectRequestedAt",
               ("desiredState" = 'connected' AND status IN ('open', 'pairing', 'connecting')
                AND "lastHeartbeatAt" IS NOT NULL
                AND "lastHeartbeatAt" > (clock_timestamp() AT TIME ZONE 'UTC') - ${HEARTBEAT_STALE_MS} * interval '1 millisecond') AS active
          FROM "WaConnection" WHERE id = 'platform' FOR UPDATE`;
      if (row.ownerUserId && row.ownerUserId !== userId) throw new PanelError("owner_taken");
      if (row.disconnectRequestedAt) throw new PanelError("disconnect_pending");
      if (row.active) {
        if (!row.ownerUserId) await writeConnection({ ownerUserId: userId }, tx);
        return "unchanged";
      }
      await writeConnection({ ownerUserId: userId, desiredState: "connected", status: "connecting", lastError: null, qr: null }, tx);
      return "requested";
    });
  } catch (error) {
    if (error instanceof PanelError) throw error;
    rethrowStoreError(error);
  }
}

/**
 * Desvincular. El almacén coordina con el servicio: si está vivo deja la
 * orden y él revoca la sesión («requested»); si no, la borra en el acto.
 * Los chats guardados se conservan.
 */
export function unlink() {
  // requestDisconnect ya repite su transacción ante 40P01/40001.
  return requestDisconnect();
}
