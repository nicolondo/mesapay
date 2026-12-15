import { z } from "zod";
import type { WaAgentMode, WaAgentState, WaMessageKind, WaStorage } from "@prisma/client";

export const CHAT_PAGE_SIZE = 50;

export const chatFilterSchema = z.object({
  q: z.string().trim().max(80).optional().transform(v => v || undefined),
  mode: z.enum(["off", "sales", "support"]).optional(),
  status: z.enum(["paused", "escalated", "opted_out", "excluded", "linked", "unlinked"]).optional(),
  cursor: z.string().max(200).optional(),
});
export type ChatFilters = z.infer<typeof chatFilterSchema>;

export function parseChatFilters(params: URLSearchParams): ChatFilters | null {
  const raw = Object.fromEntries(["q", "mode", "status", "cursor"].flatMap(key => {
    const value = params.get(key);
    return value ? [[key, value]] : [];
  }));
  const parsed = chatFilterSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * Cursor estable de la lista: último mensaje (más reciente primero; los
 * chats sin mensajes al final) y el id para desempatar.
 */
export type ChatCursor = { at: string | null; id: string };

export function encodeChatCursor(cursor: ChatCursor): string {
  return Buffer.from(JSON.stringify([cursor.at, cursor.id])).toString("base64url");
}

export function decodeChatCursor(value: string | undefined): ChatCursor | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [at, id] = parsed;
    if (typeof id !== "string" || !id || id.length > 64) return null;
    if (at !== null && (typeof at !== "string" || Number.isNaN(Date.parse(at)))) return null;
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

export type ChatBadge = "paused" | "escalated" | "opted_out" | "excluded" | "pending";

/** Distintivos de estado que importan al dueño (el modo va aparte). */
export function chatBadges(chat: { storage: WaStorage; agentState: WaAgentState; optedOutAt: Date | string | null }): ChatBadge[] {
  if (chat.storage === "excluded") return chat.optedOutAt || chat.agentState === "opted_out" ? ["excluded", "opted_out"] : ["excluded"];
  if (chat.optedOutAt || chat.agentState === "opted_out") return ["opted_out"];
  if (chat.agentState === "paused_human") return ["paused"];
  if (chat.agentState === "escalated") return ["escalated"];
  if (chat.agentState === "pending" || chat.agentState === "running") return ["pending"];
  return [];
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
