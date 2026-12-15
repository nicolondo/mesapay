import type { Prisma, WaAgentMode, WaAgentState, WaStorage } from "@prisma/client";
import { tryDecrypt } from "@/lib/crypto";
import { db } from "@/lib/db";
import {
  CHAT_PAGE_SIZE, chatBadges, decodeChatCursor, encodeChatCursor, nameMatches, normalizeName, previewLine, searchDigits,
  type ChatBadge, type ChatCursor, type ChatFilters,
} from "./chatFilters";
import { PanelError } from "./errors";
import { chatReasons, reasonSelect, type EscalationCode, type PauseCode, type SystemEscalation } from "./storeCompat";

export type ChatSummary = {
  id: string;
  name: string | null;
  phoneE164: string | null;
  preview: string | null;
  lastMessageAt: string | null;
  mode: WaAgentMode;
  state: WaAgentState;
  storage: WaStorage;
  badges: ChatBadge[];
  version: number;
  lead: { id: string; name: string } | null;
  identityConflictAt: string | null;
  pauseCode: PauseCode | null;
  escalationCode: EscalationCode | null;
  /** Motivo puesto por el propio agente (turno vencido, límite…), como código. */
  escalationReason: SystemEscalation | null;
  /** Sólo en el detalle del chat y si la nota no es del sistema; en la lista siempre null. */
  escalationNote: string | null;
};

const select = {
  id: true, pushNameEnc: true, phoneE164: true, lastMessageAt: true, lastMessagePreviewEnc: true,
  agentMode: true, agentState: true, storage: true, optedOutAt: true, version: true, identityConflictAt: true,
  lead: { select: { id: true, name: true } },
  ...reasonSelect,
} satisfies Prisma.WaChatSelect;

type Row = Prisma.WaChatGetPayload<{ select: typeof select }>;

function summary(row: Row, detail = false): ChatSummary {
  const escalated = row.agentState === "escalated";
  const reasons = chatReasons(escalated ? row : { ...row, escalationNoteEnc: null }, detail && escalated);
  return {
    id: row.id,
    name: tryDecrypt(row.pushNameEnc),
    phoneE164: row.phoneE164,
    // Un chat excluido no conserva vista previa; si quedara alguna, no se muestra.
    preview: row.storage === "full" ? previewLine(tryDecrypt(row.lastMessagePreviewEnc)) : null,
    lastMessageAt: row.lastMessageAt?.toISOString() ?? null,
    mode: row.agentMode,
    state: row.agentState,
    storage: row.storage,
    badges: chatBadges(row),
    version: row.version,
    lead: row.lead,
    identityConflictAt: row.identityConflictAt?.toISOString() ?? null,
    pauseCode: row.agentState === "paused_human" ? reasons.pauseCode : null,
    escalationCode: escalated ? reasons.escalationCode : null,
    escalationReason: escalated ? reasons.escalationReason : null,
    escalationNote: reasons.escalationNote,
  };
}

function filterWhere(filters: ChatFilters): Prisma.WaChatWhereInput {
  const and: Prisma.WaChatWhereInput[] = [{ kind: "individual" }];
  // Los excluidos sólo aparecen cuando se piden, para poder volver a incluirlos.
  and.push({ storage: filters.status === "excluded" ? "excluded" : "full" });
  if (filters.mode) and.push({ agentMode: filters.mode });
  if (filters.status === "paused") and.push({ agentState: "paused_human" });
  if (filters.status === "escalated") and.push({ agentState: "escalated" });
  if (filters.status === "opted_out") and.push({ OR: [{ agentState: "opted_out" }, { optedOutAt: { not: null } }] });
  if (filters.status === "linked") and.push({ leadId: { not: null } });
  if (filters.status === "unlinked") and.push({ leadId: null });
  if (filters.status === "identity") and.push({ identityConflictAt: { not: null } });
  return { AND: and };
}

const order = [{ lastMessageAt: { sort: "desc" as const, nulls: "last" as const } }, { id: "desc" as const }];

// Orden de la lista: más reciente primero, sin mensajes al final, id para desempatar.
function before(a: { lastMessageAt: Date | null; id: string }, cursor: ChatCursor) {
  if (cursor.at === null) return a.lastMessageAt === null && a.id < cursor.id;
  if (a.lastMessageAt === null) return true;
  const at = Date.parse(cursor.at);
  return a.lastMessageAt.getTime() < at || (a.lastMessageAt.getTime() === at && a.id < cursor.id);
}

function afterCursor(cursor: ChatCursor | null): Prisma.WaChatWhereInput | null {
  if (!cursor) return null;
  if (cursor.at === null) return { lastMessageAt: null, id: { lt: cursor.id } };
  const at = new Date(cursor.at);
  return { OR: [
    { lastMessageAt: { lt: at } },
    { lastMessageAt: at, id: { lt: cursor.id } },
    { lastMessageAt: null },
  ] };
}

function cursorOf(row: { lastMessageAt: Date | null; id: string }) {
  return encodeChatCursor({ at: row.lastMessageAt?.toISOString() ?? null, id: row.id });
}

/**
 * Búsqueda. Los nombres están cifrados, así que no se pueden buscar en SQL:
 * se descifran en el servidor los de los chats que ya cumplen los filtros
 * (individuales; unos pocos miles), y el número y el prospecto se comparan
 * en el mismo recorrido. La paginación sigue el mismo orden y cursor, en
 * memoria, sin enviar miles de ids a la base. Nada en claro se guarda.
 */
async function searchPage(base: Prisma.WaChatWhereInput, q: string, cursor: ChatCursor | null, take: number) {
  const candidates = await db.waChat.findMany({
    where: base,
    orderBy: order,
    select: { id: true, lastMessageAt: true, pushNameEnc: true, phoneE164: true, lead: { select: { name: true } } },
  });
  const digits = searchDigits(q);
  const needle = normalizeName(q);
  const matches: typeof candidates = [];
  for (const row of candidates) {
    if (cursor && !before(row, cursor)) continue;
    const hit = nameMatches(tryDecrypt(row.pushNameEnc), q) ||
      (!!row.lead && normalizeName(row.lead.name).includes(needle)) ||
      (!!digits && !!row.phoneE164 && row.phoneE164.includes(digits));
    if (hit) matches.push(row);
    if (matches.length === take) break;
  }
  return matches;
}

export async function listChats(filters: ChatFilters) {
  const limit = filters.limit ?? CHAT_PAGE_SIZE;
  const cursor = filters.cursor ? decodeChatCursor(filters.cursor) : null;
  if (filters.cursor && !cursor) throw new PanelError("invalid");
  const base = filterWhere(filters);
  let rows: Row[];
  if (filters.q) {
    // Como mucho limit + 1 ids por consulta.
    const page = await searchPage(base, filters.q, cursor, limit + 1);
    const found = await db.waChat.findMany({ where: { id: { in: page.map(row => row.id) } }, select });
    const byId = new Map(found.map(row => [row.id, row]));
    rows = page.flatMap(row => byId.get(row.id) ?? []);
  } else {
    const after = afterCursor(cursor);
    rows = await db.waChat.findMany({ where: after ? { AND: [base, after] } : base, orderBy: order, take: limit + 1, select });
  }
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    chats: page.map(row => summary(row)),
    nextCursor: rows.length > limit && last ? cursorOf(last) : null,
  };
}

export async function chatSummary(chatId: string) {
  const row = await db.waChat.findFirst({ where: { id: chatId, kind: "individual" }, select });
  if (!row) throw new PanelError("not_found");
  return summary(row, true);
}

/**
 * Propuestas que el dueño puede resolver: chat incluido, sin «no contactar»,
 * sin conflicto de identidad y con texto. La bandeja, el recuento y la
 * aprobación usan exactamente este mismo filtro.
 */
export const proposalWhere = {
  status: "proposed",
  textEnc: { not: null },
  chat: { kind: "individual", storage: "full", optedOutAt: null, agentState: { not: "opted_out" }, identityConflictAt: null },
} satisfies Prisma.WaOutboxWhereInput;

export async function pendingProposalCount() {
  return db.waOutbox.count({ where: proposalWhere });
}
