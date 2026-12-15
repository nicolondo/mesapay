import { z } from "zod";
import { mediaFileName, parseRange } from "@/lib/whatsapp/media";
import { readMedia, requestMedia } from "@/lib/whatsapp/panel/media";
import { fail, json, limit, panelRoute, readJson } from "../../../../../guard";

type Params = { id: string; messageId: string };

/**
 * Nota de voz, audio o imagen de un mensaje. Sólo el dueño del buzón (guardia
 * común). Tipo de la lista permitida, sin adivinar, nombre fijo y sin caché.
 * Admite un tramo Range (206): Safari e iOS lo exigen para reproducir audio.
 */
export const GET = panelRoute<Params>(async (_actor, req, { id, messageId }) => {
  const { mime, data } = await readMedia(id, messageId);
  const headers: Record<string, string> = {
    "Content-Type": mime,
    "X-Content-Type-Options": "nosniff",
    "Content-Disposition": `inline; filename="${mediaFileName(mime)}"`,
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Accept-Ranges": "bytes",
  };
  const range = parseRange(req.headers.get("range"), data.length);
  if (range === "unsatisfiable") {
    return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${data.length}` } });
  }
  if (range) {
    // Vistas sobre el mismo búfer descifrado: ninguna copia más por petición.
    const part = new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset + range.start, range.end + 1 - range.start);
    return new Response(part, { status: 206, headers: {
      ...headers, "Content-Length": String(part.length), "Content-Range": `bytes ${range.start}-${range.end}/${data.length}`,
    } });
  }
  return new Response(new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength), { status: 200, headers: { ...headers, "Content-Length": String(data.length) } });
});

const requestSchema = z.object({ action: z.literal("download") }).strict();

/** Pide descargar un adjunto «a pedido» (historial antiguo, caducado o tope). */
export const POST = panelRoute<Params>(async (actor, req, { id, messageId }) => {
  if (!requestSchema.safeParse(await readJson(req)).success) return fail("invalid", 400);
  await limit(actor, "bulk");
  return json({ media: await requestMedia(id, messageId) });
});
