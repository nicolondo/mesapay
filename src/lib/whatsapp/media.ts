import type { MediaRef } from "./transport";

// Reglas comunes del worker (descarga), el almacén y el panel (servir el
// archivo). Sin dependencias de Next ni de Baileys.

export type MediaKind = MediaRef["kind"];

/** Tope por tipo: más grande se marca too_large sin descargarlo entero. */
export const MEDIA_MAX_BYTES: Record<MediaKind, number> = {
  audio: 16 * 1024 * 1024,
  image: 8 * 1024 * 1024,
};

/** El historial sólo se descarga solo si el mensaje es de los últimos 30 días. */
export const MEDIA_HISTORY_DAYS = 30;
/** Techo del total guardado: al alcanzarlo, el historial deja de descargarse solo. */
export const MEDIA_STORAGE_LIMIT_BYTES = 2 * 1024 ** 3;
/** Pedidos de resubida al teléfono por hora (sólo en vivo y a pedido). */
export const MEDIA_REUPLOADS_PER_HOUR = 20;
/** El historial va más despacio que lo vivo: una descarga cada tantos ms. */
export const MEDIA_HISTORY_INTERVAL_MS = 6_000;
/** Carriles de la cola, en orden de prioridad. */
export const MEDIA_LANE = { live: 0, requested: 1, history: 2 } as const;

/** Únicos tipos que el panel sirve. Cualquier otro queda «unsupported». */
export const MEDIA_MIME_TYPES = [
  "audio/ogg", "audio/mpeg", "audio/mp4", "audio/aac", "audio/amr",
  "image/jpeg", "image/png", "image/webp",
] as const;
export type MediaMime = (typeof MEDIA_MIME_TYPES)[number];

/** "audio/ogg; codecs=opus" → "audio/ogg". Sólo devuelve tipos permitidos. */
export function allowedMime(mime: string | null | undefined): MediaMime | null {
  const base = mime?.split(";")[0].trim().toLowerCase();
  return (MEDIA_MIME_TYPES as readonly string[]).includes(base ?? "") ? base as MediaMime : null;
}

export function mediaKindOf(mime: MediaMime): MediaKind {
  return mime.startsWith("audio/") ? "audio" : "image";
}

const EXTENSION: Record<MediaMime, string> = {
  "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/aac": "aac", "audio/amr": "amr",
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp",
};

/** Nombre fijo: nunca el original del remitente. */
export function mediaFileName(mime: MediaMime) {
  return `${mediaKindOf(mime) === "audio" ? "audio" : "image"}.${EXTENSION[mime]}`;
}

const b64 = (value: unknown, max: number) =>
  typeof value === "string" && value.length <= max && /^[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : undefined;
const text = (value: unknown, max: number, pattern: RegExp) =>
  typeof value === "string" && value.length <= max && pattern.test(value) ? value : undefined;
const count = (value: unknown, max: number) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max ? value : undefined;

/**
 * Valida una referencia recibida de la biblioteca o leída de un lote de
 * historial. Sin mediaKey o sin ruta no hay nada que descargar.
 */
export function safeMediaRef(ref: MediaRef | undefined, kind: string): MediaRef | undefined {
  if (!ref || typeof ref !== "object" || ref.kind !== kind || (kind !== "audio" && kind !== "image")) return;
  const mediaKey = b64(ref.mediaKey, 64);
  const directPath = text(ref.directPath, 1024, /^\/[\x21-\x7e]*$/);
  const url = text(ref.url, 2048, /^https:\/\/[\x21-\x7e]+$/);
  const remoteJid = text(ref.remoteJid, 128, /^[0-9a-z.:_-]+@(?:s\.whatsapp\.net|lid)$/);
  const mimetype = text(ref.mimetype, 128, /^[a-z]+\/[a-z0-9.+-]+(?:\s*;\s*[\x20-\x7e]{0,96})?$/i);
  if (!mediaKey || !remoteJid || !mimetype || (!directPath && !url)) return;
  return {
    kind, remoteJid, mediaKey, directPath, url, mimetype,
    fileSha256: b64(ref.fileSha256, 64), fileEncSha256: b64(ref.fileEncSha256, 64),
    fileLength: count(ref.fileLength, 2 ** 40), seconds: count(ref.seconds, 86_400),
    ptt: kind === "audio" && ref.ptt === true ? true : undefined,
  };
}

export type ByteRange = { start: number; end: number };

/**
 * Cabecera Range de un único tramo en bytes (RFC 9110). null: servir entero
 * (sin cabecera, sintaxis no válida o varios tramos); "unsatisfiable": 416.
 */
export function parseRange(header: string | null, size: number): ByteRange | null | "unsatisfiable" {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!suffix || !size) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (match[2] && Number(match[2]) < start) return null;
  if (start >= size) return "unsatisfiable";
  return { start, end };
}
