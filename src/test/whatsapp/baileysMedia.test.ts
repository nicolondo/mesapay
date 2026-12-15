import { randomBytes } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { encryptedStream } from "baileys";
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

it("sin sesión abierta no pide resubidas", async () => {
  const { ref } = await encrypted(randomBytes(10), "audio");
  expect(await failure(new BaileysTransport(1).reuploadMedia({ messageId: "id", fromMe: false }, ref, new AbortController().signal))).toBe("failed");
});
