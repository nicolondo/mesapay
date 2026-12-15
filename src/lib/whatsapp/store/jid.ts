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
    const local = user.replace(/:\d+$/, "").replace(domain === "lid" ? /_1$/ : /_0$/, "");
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

// Los servidores y agentes especiales no se pueden convertir en un teléfono.
// Contar por clase, sin imprimir el JID ni inundar los registros con historial.
const ignored = new Map<string, number>();
export function individualJid(input: string | undefined | null): string | undefined {
  const raw = input?.trim().toLowerCase() ?? "";
  let kind: string;
  if (/@hosted(?:\.lid)?$|_12[89](:\d+)?@/.test(raw)) kind = "hosted";
  else if (/@bot$/.test(raw)) kind = "bot";
  else if (/^[^@]+_/.test(raw) && !/(_0(:\d+)?@s\.whatsapp\.net|_1(:\d+)?@lid)$/.test(raw)) kind = "agent";
  else {
    try {
      kind = chatKind(raw);
      if (kind === "individual") {
        const jid = normalizeJid(raw);
        if (/^\d{1,20}@/.test(jid) && raw.length <= 64) return jid;
        kind = "invalid";
      }
    } catch { kind = "unknown"; }
  }
  const count = (ignored.get(kind) ?? 0) + 1;
  ignored.set(kind, count);
  if (count === 1 || count % 100 === 0) console.info("wa:ignored", kind, count);
}
