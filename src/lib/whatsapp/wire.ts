import type { Identity, WireMessage } from "./transport";
import { individualJid } from "./store/jid";
import { safeMediaRef } from "./media";

export const nameRank = { push: 0, verified: 1, saved: 2 } as const;

export type ContactFields = {
  id?: string; name?: string; verifiedName?: string; notify?: string; lid?: string; phoneNumber?: string; username?: string;
};

// PUSH_NAME sólo lleva id y notify. El nombre y el alias son independientes.
export function contactIdentity(contact: ContactFields): Identity[] {
  const jid = individualJid(contact.id);
  if (!jid) return [];
  const alt = jid.endsWith("@lid") ? contact.phoneNumber : contact.lid;
  const altJid = alt ? individualJid(alt) : undefined;
  // El historial rellena name con el usuario que eligió el propio contacto
  // (history.js: displayName || name || username): eso no es un nombre guardado.
  const username = contact.username?.trim();
  const name = contact.name?.trim();
  const saved = name && name !== username ? name : undefined;
  const verified = contact.verifiedName?.trim();
  const pushName = (saved || verified || contact.notify?.trim() || name)?.slice(0, 200);
  if (!pushName && !altJid) return [];
  return [{ jid, altJid, pushName, nameSource: saved ? "saved" : verified ? "verified" : "push" }];
}

let rejected = 0;
export function messageId(id?: string | null): id is string {
  return typeof id === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(id);
}
export function safeMessage(msg: WireMessage): WireMessage | undefined {
  const jid = individualJid(msg.jid);
  if (!jid) return;
  if (!messageId(msg.messageId) || !Number.isSafeInteger(msg.timestampMs) ||
      msg.timestampMs <= 0 || msg.timestampMs > 253402300799999) {
    if (++rejected === 1 || rejected % 100 === 0) console.info("wa:ignored", "invalid_message", rejected);
    return;
  }
  const mime = msg.mediaMime;
  return {
    ...msg, jid, pushName: msg.pushName?.slice(0, 200),
    quotedWaId: messageId(msg.quotedWaId) ? msg.quotedWaId : undefined,
    mediaMime: mime && /^(?:audio|video|image|application|text)\/[a-z0-9][a-z0-9.+-]{0,63}$/i.test(mime) ? mime : undefined,
    media: safeMediaRef(msg.media, msg.kind),
  };
}
