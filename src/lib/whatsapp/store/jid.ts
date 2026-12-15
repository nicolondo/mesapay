import type { WaChatKind } from "@prisma/client";

// No inferir un país ni interpretar los dígitos de un LID como teléfono.
export function normalizePhoneE164(value: string): string | null {
  const digits = value.trim().replace(/[ ().-]/g, "").replace(/^\+/, "");
  return /^[1-9]\d{7,14}$/.test(digits) ? "+" + digits : null;
}

export function normalizeJid(value: string): string {
  const jid = value.trim().toLowerCase();
  const parts = /^([^@\s]+)@([^@\s]+)$/.exec(jid);
  if (!parts) throw new Error("WA_INVALID_JID");
  const [, user, domain] = parts;
  if (domain === "s.whatsapp.net" || domain === "lid") {
    const local = user.replace(/:\d+$/, "");
    if (!/^\d+$/.test(local)) throw new Error("WA_INVALID_JID");
    return local + "@" + domain;
  }
  return jid;
}

export function chatKind(value: string): WaChatKind {
  const jid = normalizeJid(value);
  if (jid === "status@broadcast") return "status";
  if (jid.endsWith("@broadcast")) return "broadcast";
  if (jid.endsWith("@newsletter")) return "newsletter";
  if (jid.endsWith("@g.us")) return "group";
  if (jid.endsWith("@lid") || jid.endsWith("@s.whatsapp.net")) return "individual";
  throw new Error("WA_UNKNOWN_JID_DOMAIN");
}

export function phoneFromJid(value: string): string | null {
  const jid = normalizeJid(value);
  return jid.endsWith("@s.whatsapp.net") ? normalizePhoneE164(jid.split("@")[0]) : null;
}
