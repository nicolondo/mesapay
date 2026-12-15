import { randomBytes } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { EventEmitter } from "node:events";
import { aesEncryptGCM, encryptedStream, hkdf, proto } from "baileys";
import { afterEach, expect, it, vi } from "vitest";
import { BaileysTransport } from "@/lib/whatsapp/baileysTransport";
import { MediaDownloadError, type MediaRef } from "@/lib/whatsapp/transport";

// Fuera de src/lib/whatsapp: sólo el adaptador puede importar baileys (imports.test.ts).
// El adaptador real contra un archivo cifrado como lo cifra WhatsApp, con
// fetch simulado: ninguna llamada sale a la red.
async function encrypted(data: Buffer, kind: "audio" | "image") {
  const result = await encryptedStream(data, kind);
  const body = await readFile(result.encFilePath);
  await rm(result.encFilePath, { force: true });
  const ref: MediaRef = {
    kind, remoteJid: "573001234567@s.whatsapp.net", mediaKey: Buffer.from(result.mediaKey).toString("base64"),
    directPath: "/v/t62.7117-24/prueba.enc", mimetype: kind === "audio" ? "audio/ogg; codecs=opus" : "image/jpeg",
    fileLength: result.fileLength,
  };
  return { ref, body };
}
function serve(status: number, body?: Buffer) {
  const fetch = vi.fn(async (url: string) => {
    expect(new URL(url).host).toBe("mmg.whatsapp.net");
    return new Response(body ? new Uint8Array(body) : null, { status });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
const options = (maxBytes = 1024 * 1024) => ({ maxBytes, signal: new AbortController().signal });
async function failure(promise: Promise<unknown>) {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(MediaDownloadError);
  return (error as MediaDownloadError).code;
}

afterEach(() => { vi.unstubAllGlobals(); });

it("descarga y descifra una nota de voz con la API de Baileys 7.2.2", async () => {
  const audio = randomBytes(70_000);
  const { ref, body } = await encrypted(audio, "audio");
  const fetch = serve(200, body);
  const data = await new BaileysTransport(1).downloadMedia(ref, options());
  expect(data.equals(audio)).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("404/410 es «gone» (pedir resubida); otro error o un MAC alterado, «failed»", async () => {
  const { ref, body } = await encrypted(randomBytes(1000), "image");
  const transport = new BaileysTransport(1);
  serve(404);
  expect(await failure(transport.downloadMedia(ref, options()))).toBe("gone");
  serve(410);
  expect(await failure(transport.downloadMedia(ref, options()))).toBe("gone");
  serve(500);
  expect(await failure(transport.downloadMedia(ref, options()))).toBe("failed");
  const tampered = Buffer.from(body);
  tampered[tampered.length - 1] ^= 1;
  serve(200, tampered);
  expect(await failure(transport.downloadMedia(ref, options()))).toBe("failed");
});

it("el tope corta la descarga aunque el tamaño no venga declarado", async () => {
  const { ref, body } = await encrypted(randomBytes(200_000), "audio");
  const transport = new BaileysTransport(1);
  const declared = serve(200, body);
  expect(await failure(transport.downloadMedia(ref, options(100_000)))).toBe("too_large");
  expect(declared).not.toHaveBeenCalled();
  serve(200, body);
  expect(await failure(transport.downloadMedia({ ...ref, fileLength: undefined }, options(100_000)))).toBe("too_large");
});

// Socket mínimo: sólo lo que usa reuploadMedia.
function connected() {
  const ev = new EventEmitter();
  const sent: unknown[] = [];
  const transport = new BaileysTransport(1);
  Object.assign(transport as object, {
    open: true,
    socket: { ev, sendNode: async (node: unknown) => { sent.push(node); }, getMediaHost: () => "mmg.whatsapp.net" },
    session: { state: { creds: { me: { id: "573009998877:4@s.whatsapp.net" } } } },
  });
  return { transport, ev, sent };
}
// Respuesta del teléfono cifrada como la cifra WhatsApp (MediaRetryNotification).
function phoneAnswer(mediaKey: string, messageId: string, result: number, directPath?: string) {
  const plaintext = proto.MediaRetryNotification.encode({ stanzaId: messageId, directPath, result }).finish();
  const iv = randomBytes(12);
  const key = hkdf(Buffer.from(mediaKey, "base64"), 32, { info: "WhatsApp Media Retry Notification" });
  return { key: { id: messageId }, media: { ciphertext: aesEncryptGCM(plaintext, key, iv, Buffer.from(messageId)), iv } };
}

it("resubida: un único pedido, ruta nueva y el listener se retira (también al vencer el plazo)", async () => {
  const { ref } = await encrypted(randomBytes(10), "audio");
  const ok = connected();
  const pending = ok.transport.reuploadMedia({ messageId: "MSG1", fromMe: false }, ref, new AbortController().signal);
  await vi.waitFor(() => expect(ok.sent.length).toBe(1));
  expect(ok.ev.listenerCount("messages.media-update")).toBe(1);
  // Otro mensaje no responde a este pedido.
  ok.ev.emit("messages.media-update", [phoneAnswer(ref.mediaKey, "OTRO", proto.MediaRetryNotification.ResultType.SUCCESS, "/x")]);
  ok.ev.emit("messages.media-update", [phoneAnswer(ref.mediaKey, "MSG1", proto.MediaRetryNotification.ResultType.SUCCESS, "/v/t62/nuevo.enc")]);
  expect(await pending).toMatchObject({ directPath: "/v/t62/nuevo.enc", url: "https://mmg.whatsapp.net/v/t62/nuevo.enc" });
  expect(ok.ev.listenerCount("messages.media-update")).toBe(0);

  // El teléfono ya no lo tiene: «gone» y sin listener.
  const missing = connected();
  const refused = missing.transport.reuploadMedia({ messageId: "MSG2", fromMe: false }, ref, new AbortController().signal);
  await vi.waitFor(() => expect(missing.sent.length).toBe(1));
  missing.ev.emit("messages.media-update", [phoneAnswer(ref.mediaKey, "MSG2", proto.MediaRetryNotification.ResultType.NOT_FOUND)]);
  expect(await failure(refused)).toBe("gone");
  expect(missing.ev.listenerCount("messages.media-update")).toBe(0);

  // Sin respuesta: el plazo (o el apagado) lo corta y retira el listener.
  const silent = connected();
  const abort = new AbortController();
  const waiting = silent.transport.reuploadMedia({ messageId: "MSG3", fromMe: false }, ref, abort.signal);
  await vi.waitFor(() => expect(silent.ev.listenerCount("messages.media-update")).toBe(1));
  abort.abort();
  expect(await failure(waiting)).toBe("failed");
  expect(silent.ev.listenerCount("messages.media-update")).toBe(0);
});

it("sin sesión abierta no pide resubidas", async () => {
  const { ref } = await encrypted(randomBytes(10), "audio");
  expect(await failure(new BaileysTransport(1).reuploadMedia({ messageId: "id", fromMe: false }, ref, new AbortController().signal))).toBe("failed");
});

it("señal ya abortada rechaza al instante sin registrar listeners", async () => {
  const { ref } = await encrypted(randomBytes(10), "audio");
  const { transport, ev, sent } = connected();
  const abort = new AbortController();
  abort.abort();
  expect(await failure(transport.reuploadMedia({ messageId: "MSG0", fromMe: false }, ref, abort.signal))).toBe("failed");
  expect(ev.listenerCount("messages.media-update")).toBe(0);
  expect(sent.length).toBe(0);
});
