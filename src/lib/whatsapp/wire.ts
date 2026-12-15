import type { WireMessage } from "./transport";
import { individualJid } from "./store/jid";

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
  };
}
