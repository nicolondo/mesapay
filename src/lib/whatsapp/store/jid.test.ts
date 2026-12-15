import { describe, expect, it } from "vitest";
import { chatKind, normalizeJid, normalizePhoneE164, phoneFromJid } from "./jid";

describe("WhatsApp identities", () => {
  it.each([
    ["573001234567:2@s.whatsapp.net", "individual"], ["123456:3@lid", "individual"],
    ["123-456@g.us", "group"], ["status@broadcast", "status"],
    ["456@broadcast", "broadcast"], ["123@newsletter", "newsletter"],
  ])("classifies %s", (jid, kind) => expect(chatKind(jid)).toBe(kind));

  it("strips the device and never treats a LID, group or list as a phone", () => {
    expect(normalizeJid(" 123456:3@LID ")).toBe("123456@lid");
    expect(phoneFromJid("573001234567:1@s.whatsapp.net")).toBe("+573001234567");
    for (const jid of ["573001234567@lid", "123@g.us", "123@broadcast"]) {
      expect(phoneFromJid(jid)).toBeNull();
    }
  });

  it("validates E.164 without guessing or truncating", () => {
    expect(normalizePhoneE164(" +57 (300) 123-4567 ")).toBe("+573001234567");
    for (const invalid of ["123", "0123456789", "12x", "1234567890123456", "", "123@lid"]) {
      expect(normalizePhoneE164(invalid)).toBeNull();
    }
    for (const jid of ["@lid", "abc@s.whatsapp.net", "1@lid@lid", "2@unknown"]) {
      expect(() => chatKind(jid)).toThrow();
    }
  });
});
