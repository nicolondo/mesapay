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
};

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
}
