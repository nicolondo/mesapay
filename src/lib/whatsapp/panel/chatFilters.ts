import { z } from "zod";
import type { WaAgentMode, WaAgentState, WaMessageKind, WaStorage } from "@prisma/client";

export const CHAT_PAGE_SIZE = 50;
/** Tope para el refresco de lo ya cargado (sondeo). */
export const CHAT_REFRESH_MAX = 200;

export const chatFilterSchema = z.object({
  q: z.string().trim().max(80).optional().transform(v => v || undefined),
  mode: z.enum(["off", "sales", "support"]).optional(),
  status: z.enum(["paused", "escalated", "opted_out", "excluded", "linked", "unlinked", "identity"]).optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(CHAT_REFRESH_MAX).optional(),
}).strict();
export type ChatFilters = z.infer<typeof chatFilterSchema>;

export function parseChatFilters(params: URLSearchParams): ChatFilters | null {
  // Un parámetro desconocido o repetido es una petición mal formada.
  const keys = [...params.keys()];
  if (new Set(keys).size !== keys.length) return null;
  const raw = Object.fromEntries(keys.flatMap(key => {
    const value = params.get(key);
    return value ? [[key, value]] : [];
  }));
  const parsed = chatFilterSchema.safeParse(raw);
  return parsed.success && (!parsed.data.cursor || decodeChatCursor(parsed.data.cursor)) ? parsed.data : null;
}

/**
 * Cursor estable de la lista: último mensaje (más reciente primero; los
 * chats sin mensajes al final) y el id para desempatar.
 */
export type ChatCursor = { at: string | null; id: string };

export function encodeChatCursor(cursor: ChatCursor): string {
  return Buffer.from(JSON.stringify([cursor.at, cursor.id])).toString("base64url");
}

// Fechas de un cursor: ISO exacto (como lo produce el servidor) y dentro de
// un rango razonable; una fecha extrema rompería la consulta.
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const MIN_AT = Date.UTC(2009, 0, 1); // antes de WhatsApp no hay mensajes
const MAX_AT_AHEAD = 366 * 86_400_000;

export function decodeChatCursor(value: string | undefined, now = Date.now()): ChatCursor | null {
  if (!value || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [at, id] = parsed;
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
    if (at === null) return { at, id };
    if (typeof at !== "string" || !ISO.test(at)) return null;
    const time = Date.parse(at);
    if (Number.isNaN(time) || new Date(time).toISOString() !== at || time < MIN_AT || time > now + MAX_AT_AHEAD) return null;
    return { at, id };
  } catch {
    return null;
  }
}

/** Dígitos de la búsqueda, para encontrar «300 123» en «+57300123…». */
export function searchDigits(q: string | undefined): string | null {
  const digits = (q ?? "").replace(/\D/g, "");
  return digits.length >= 3 ? digits : null;
}

/** Para comparar nombres: sin mayúsculas ni tildes («José» = «jose»). */
export function normalizeName(value: string): string {
  return value.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}

export function nameMatches(name: string | null, q: string): boolean {
  const needle = normalizeName(q);
  return !!name && !!needle && normalizeName(name).includes(needle);
}

export type ChatBadge = "paused" | "escalated" | "opted_out" | "excluded" | "pending" | "identity";

type BadgeInput = { storage: WaStorage; agentState: WaAgentState; optedOutAt: Date | string | null; identityConflictAt?: Date | string | null };

/** Distintivos de estado que importan al dueño (el modo va aparte). */
export function chatBadges(chat: BadgeInput): ChatBadge[] {
  const identity: ChatBadge[] = chat.identityConflictAt ? ["identity"] : [];
  if (chat.storage === "excluded") return chat.optedOutAt || chat.agentState === "opted_out" ? ["excluded", "opted_out"] : ["excluded"];
  if (chat.optedOutAt || chat.agentState === "opted_out") return [...identity, "opted_out"];
  if (chat.agentState === "paused_human") return [...identity, "paused"];
  if (chat.agentState === "escalated") return [...identity, "escalated"];
  if (chat.agentState === "pending" || chat.agentState === "running") return [...identity, "pending"];
  return identity;
}

/** ¿Tiene sentido ofrecer «Reanudar»? */
export function canResume(chat: { storage: WaStorage; agentState: WaAgentState }) {
  return chat.storage === "full" && (chat.agentState === "paused_human" || chat.agentState === "escalated");
}

export const MODE_ORDER: readonly WaAgentMode[] = ["off", "sales", "support"];

/** Los mensajes que no son texto se muestran por su tipo. */
export function messageLabelKind(kind: WaMessageKind, text: string | null): WaMessageKind | null {
  return kind === "text" && text !== null ? null : kind;
}

/** Vista previa en una línea, sin saltos y con un tope de caracteres. */
export function previewLine(text: string | null, max = 90): string | null {
  if (text === null) return null;
  const line = text.replace(/\s+/g, " ").trim();
  if (!line) return null;
  const chars = Array.from(line);
  return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : line;
}
