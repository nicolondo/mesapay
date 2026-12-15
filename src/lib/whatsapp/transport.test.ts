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

it("projects captions and type without quoted content, nor keys of a message it cannot download", () => {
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

it("keeps the download reference of voice notes and images only, validated", () => {
  const base = { key: { remoteJid: "573001234567@s.whatsapp.net", id: "id" }, messageTimestamp: Math.floor(Date.now() / 1000) };
  const media = {
    mediaKey: Buffer.alloc(32, 1), fileSha256: Buffer.alloc(32, 2), fileEncSha256: Buffer.alloc(32, 3),
    directPath: "/v/t62.7117-24/abc.enc?oh=1&oe=2", url: "https://mmg.whatsapp.net/v/t62.7117-24/abc.enc",
  };
  const voice = projectMessage({ ...base, message: { audioMessage: {
    ...media, mimetype: "audio/ogg; codecs=opus", seconds: 42, ptt: true, fileLength: 12_345,
  } } });
  expect(voice?.media).toEqual({
    kind: "audio", remoteJid: base.key.remoteJid, mediaKey: Buffer.alloc(32, 1).toString("base64"),
    directPath: media.directPath, url: media.url, mimetype: "audio/ogg; codecs=opus",
    fileSha256: Buffer.alloc(32, 2).toString("base64"), fileEncSha256: Buffer.alloc(32, 3).toString("base64"),
    fileLength: 12_345, seconds: 42, ptt: true,
  });
  const image = projectMessage({ ...base, message: { imageMessage: { ...media, mimetype: "image/jpeg", caption: "foto" } } });
  expect(image).toMatchObject({ kind: "image", text: "foto", media: { kind: "image", mimetype: "image/jpeg" } });
  expect(image?.media?.ptt).toBeUndefined();
  // Vídeo, documento y sticker siguen siendo sólo una etiqueta.
  for (const message of [{ videoMessage: { ...media, mimetype: "video/mp4" } },
    { documentMessage: { ...media, mimetype: "application/pdf" } }, { stickerMessage: { ...media, mimetype: "image/webp" } }]) {
    expect(projectMessage({ ...base, message })?.media).toBeUndefined();
  }
  // Sin ruta o con una ruta no válida no hay nada que descargar.
  expect(projectMessage({ ...base, message: { audioMessage: { mediaKey: media.mediaKey, mimetype: "audio/ogg" } } })?.media).toBeUndefined();
  expect(projectMessage({ ...base, message: { audioMessage: { ...media, directPath: "v/x", url: "http://evil.test/x" } } })?.media).toBeUndefined();
});
