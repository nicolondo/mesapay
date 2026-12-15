import QRCode from "qrcode";
import { db } from "@/lib/db";
import { readConnection } from "../store/connection";
import { deriveConnectionState, type PanelConnectionState } from "./connectionState";
import { PanelError } from "./errors";

export type ConnectionView = {
  state: PanelConnectionState;
  phoneE164: string | null;
  displayName: string | null;
  errorCode: string | null;
  connectedAt: string | null;
  lastHeartbeatAt: string | null;
  qrSvg: string | null;
  qrExpiresAt: string | null;
  hasOwner: boolean;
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
    errorCode: state === "error" ? connection.lastError : null,
    connectedAt: iso(connection.connectedAt),
    lastHeartbeatAt: iso(connection.lastHeartbeatAt),
    qrSvg,
    qrExpiresAt: qrSvg ? iso(connection.qrExpiresAt) : null,
    hasOwner: connection.ownerUserId !== null,
  };
}

/**
 * Pide al servicio que vincule. El primer platform_admin que lo hace queda
 * como dueño del buzón; el reclamo es condicional para que dos
 * administradores a la vez no puedan quedar ambos.
 */
export async function requestLink(userId: string) {
  await readConnection();
  const { count } = await db.waConnection.updateMany({
    where: { id: "platform", OR: [{ ownerUserId: null }, { ownerUserId: userId }] },
    data: { ownerUserId: userId, desiredState: "connected", lastError: null },
  });
  if (count !== 1) throw new PanelError("owner_taken");
}

/**
 * Desvincular borra la sesión guardada: sin sus llaves no hay forma de
 * reconectar sin un QR nuevo. Los chats y su historial se conservan.
 */
export async function unlink() {
  await readConnection();
  await db.$transaction([
    db.waAuthKey.deleteMany(),
    db.waConnection.update({
      where: { id: "platform" },
      data: {
        desiredState: "disconnected", status: "logged_out", qrEnc: null, qrExpiresAt: null,
        phoneE164: null, displayNameEnc: null, connectedAt: null, lastError: null,
      },
    }),
  ]);
}
