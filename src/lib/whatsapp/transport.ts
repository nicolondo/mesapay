import type { WaMessageKind, WaNameSource } from "@prisma/client";

export type Identity = { jid: string; altJid?: string; pushName?: string; nameSource?: WaNameSource };
export type WireMessage = Identity & {
  messageId: string;
  fromMe: boolean;
  timestampMs: number;
  kind: WaMessageKind;
  text?: string;
  mediaMime?: string;
  quotedWaId?: string;
  /** Sólo notas de voz, audios e imágenes: lo necesario para descargarlos después. */
  media?: MediaRef;
};

/**
 * Referencia de descarga de un adjunto de WhatsApp (cifrado en origen).
 * mediaKey y los hashes en base64. Se guarda cifrada hasta descargarlo.
 */
export type MediaRef = {
  kind: "audio" | "image";
  /** remoteJid original del mensaje: lo exige la solicitud de resubida. */
  remoteJid: string;
  mediaKey: string;
  directPath?: string;
  url?: string;
  fileSha256?: string;
  fileEncSha256?: string;
  mimetype: string;
  fileLength?: number;
  seconds?: number;
  ptt?: boolean;
};

export type MediaTarget = { messageId: string; fromMe: boolean };

/**
 * gone: WhatsApp ya no lo sirve (404/410), se puede pedir una resubida.
 * too_large: supera el tope. failed: error transitorio o de integridad.
 */
export class MediaDownloadError extends Error {
  constructor(readonly code: "gone" | "too_large" | "failed") {
    super(`WA_MEDIA_${code.toUpperCase()}`);
  }
}

export type TransportEvent =
  | { type: "qr"; value: string; expiresAt: Date }
  | { type: "open"; phone?: string; displayName?: string }
  | { type: "close"; code: number; pairingExpired?: boolean }
  | { type: "message"; message: WireMessage }
  | { type: "history"; messages: WireMessage[]; identities?: Identity[] }
  | { type: "identity"; identity: Identity }
  | { type: "ack"; messageId: string }
  | { type: "rejected"; messageId: string; code: 463 | 479 }
  | { type: "revoke"; jid: string; messageId: string; timestampMs?: number }
  | { type: "auth_error"; transient?: boolean };

export type Receive = (event: TransportEvent) => Promise<void>;

export interface Transport {
  // Sólo el índice inverso de Signal. Nunca consulta la red.
  getPNForLID(lid: string): Promise<string | null>;
  pauseInput(paused: boolean): void;
  connect(receive: Receive): Promise<void>;
  // La promesa confirma la escritura en el socket. El acuse llega por separado.
  sendText(jid: string, text: string, messageId: string): Promise<void>;
  markRead(jid: string, messageId: string): Promise<void>;
  setTyping(jid: string, on: boolean): Promise<void>;
  logout(): Promise<void>;
  close(): Promise<void>;
  /** Descarga y descifra el adjunto, sin superar maxBytes. Lanza MediaDownloadError. */
  downloadMedia(ref: MediaRef, options: { maxBytes: number; signal: AbortSignal }): Promise<Buffer>;
  /** Pide al teléfono que vuelva a subir un adjunto caducado. Devuelve la referencia nueva. */
  reuploadMedia(target: MediaTarget, ref: MediaRef, signal: AbortSignal): Promise<MediaRef>;
}
