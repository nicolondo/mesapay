import QRCode from "qrcode";
import type { WaConnectionError } from "@prisma/client";
import { db } from "@/lib/db";
import { readConnection, requestDisconnect, writeConnection } from "../store/connection";
import { deriveConnectionState, type PanelConnectionState } from "./connectionState";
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
 * Vincular o reintentar. El primer platform_admin que lo pide queda como
 * dueño del buzón (reclamo condicional: dos a la vez no pueden quedar ambos).
 * Con una baja pendiente el almacén lo rechaza: hay que esperar a que termine.
 */
export async function requestLink(userId: string) {
  await readConnection();
  const { count } = await db.waConnection.updateMany({
    where: { id: "platform", OR: [{ ownerUserId: null }, { ownerUserId: userId }] },
    data: { ownerUserId: userId },
  });
  if (count !== 1) throw new PanelError("owner_taken");
  try {
    await writeConnection({ desiredState: "connected", status: "connecting", lastError: null, qr: null });
  } catch (error) {
    rethrowStoreError(error);
  }
}

/**
 * Desvincular. El almacén coordina con el servicio: si está vivo deja la
 * orden y él revoca la sesión («requested»); si no, la borra en el acto.
 * Los chats guardados se conservan.
 */
export function unlink() {
  return requestDisconnect();
}
