import { expect, it, vi } from "vitest";
import { projectMessage } from "./baileysTransport";
import { generateOutgoingId } from "./store/outbox";
import { individualJid } from "./store/jid";

it("uses the 7.2.2 V2 id format before the transport sees the message", () => {
  const ids = new Set(Array.from({ length: 100 }, () => generateOutgoingId()));
  expect(ids.size).toBe(100);
  for (const id of ids) expect(id).toMatch(/^3EB0[A-F0-9]{18}$/);
});

it("counts unsupported JIDs by category and never logs the JID", () => {
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  try {
    expect(individualJid("123_1:2@lid")).toBe("123@lid");
    expect(individualJid("123_0:3@s.whatsapp.net")).toBe("123@s.whatsapp.net");
    for (const jid of ["54321_129:1@lid", "54321@hosted", "54321@hosted.lid", "54321@bot",
      "54321_agent:7@lid", "54321@unknown", "54321@g.us", "54321@newsletter", "status@broadcast"]) {
      expect(individualJid(jid)).toBeUndefined();
    }
    expect(log).toHaveBeenCalledWith("wa:ignored", "hosted", 1);
    expect(JSON.stringify(log.mock.calls)).not.toContain("54321");
  } finally { log.mockRestore(); }
});

it("projects captions and type without passing media, quoted content or secret keys", () => {
  const base = { key: { remoteJid: "123:1@lid", remoteJidAlt: "573001234567@s.whatsapp.net", id: "id" },
    messageTimestamp: Math.floor(Date.now() / 1000) };
  const result = projectMessage({ ...base, message: { imageMessage: {
    caption: "caption", mimetype: "image/jpeg", mediaKey: Buffer.from("sensitive"),
    contextInfo: { quotedMessage: { conversation: "private" }, stanzaId: "quote" },
  } } });
  expect(result).toMatchObject({ jid: "123@lid", altJid: base.key.remoteJidAlt, kind: "image",
    quotedWaId: "quote", text: "caption", mediaMime: "image/jpeg" });
  expect(JSON.stringify(result)).not.toMatch(/private|mediaKey/);
  expect(projectMessage({ ...base, message: { audioMessage: {} } })).toMatchObject({ kind: "audio" });
  expect(projectMessage({ ...base, message: { reactionMessage: { text: "x" } } })).toMatchObject({ kind: "reaction" });
  expect(projectMessage({ ...base, message: { editedMessage: { message: { conversation: "old" } } } })).toMatchObject({ kind: "other" });
});
