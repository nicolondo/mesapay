import type { Prisma, WaAgentMode, WaAgentState, WaStorage } from "@prisma/client";
import { tryDecrypt } from "@/lib/crypto";
import { db } from "@/lib/db";
import {
  CHAT_PAGE_SIZE, chatBadges, decodeChatCursor, encodeChatCursor, previewLine, searchDigits,
  type ChatBadge, type ChatFilters,
} from "./chatFilters";
import { PanelError } from "./errors";
import { chatReasons, reasonSelect, type EscalationCode, type PauseCode } from "./storeCompat";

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
  pauseCode: PauseCode | null;
  escalationCode: EscalationCode | null;
  /** Sólo en el detalle del chat; en la lista siempre null. */
  escalationNote: string | null;
};

const select = {
  id: true, pushName: true, phoneE164: true, lastMessageAt: true, lastMessagePreviewEnc: true,
  agentMode: true, agentState: true, storage: true, optedOutAt: true, version: true,
  lead: { select: { id: true, name: true } },
  ...reasonSelect,
} satisfies Prisma.WaChatSelect;

type Row = Prisma.WaChatGetPayload<{ select: typeof select }>;

function summary(row: Row, detail = false): ChatSummary {
  const reasons = chatReasons(row);
  return {
    id: row.id,
    name: row.pushName,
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
    pauseCode: row.agentState === "paused_human" ? reasons.pauseCode : null,
    escalationCode: row.agentState === "escalated" ? reasons.escalationCode : null,
    escalationNote: detail && row.agentState === "escalated" ? reasons.escalationNote : null,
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
  if (filters.q) {
    const digits = searchDigits(filters.q);
    and.push({ OR: [
      { pushName: { contains: filters.q, mode: "insensitive" } },
      { lead: { name: { contains: filters.q, mode: "insensitive" } } },
      ...(digits ? [{ phoneE164: { contains: digits } }] : []),
    ] });
  }
  return { AND: and };
}

// Paginación por llave (lastMessageAt DESC NULLS LAST, id DESC): estable
// aunque lleguen mensajes nuevos o haya miles de chats importados.
function afterCursor(value: string | undefined): Prisma.WaChatWhereInput | null {
  if (!value) return null;
  const cursor = decodeChatCursor(value);
  if (!cursor) throw new PanelError("invalid");
  if (cursor.at === null) return { lastMessageAt: null, id: { lt: cursor.id } };
  const at = new Date(cursor.at);
  return { OR: [
    { lastMessageAt: { lt: at } },
    { lastMessageAt: at, id: { lt: cursor.id } },
    { lastMessageAt: null },
  ] };
}

export async function listChats(filters: ChatFilters, limit = CHAT_PAGE_SIZE) {
  const where = filterWhere(filters);
  const after = afterCursor(filters.cursor);
  const rows = await db.waChat.findMany({
    where: after ? { AND: [where, after] } : where,
    orderBy: [{ lastMessageAt: { sort: "desc", nulls: "last" } }, { id: "desc" }],
    take: limit + 1,
    select,
  });
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    chats: page.map(row => summary(row)),
    nextCursor: rows.length > limit && last
      ? encodeChatCursor({ at: last.lastMessageAt?.toISOString() ?? null, id: last.id })
      : null,
  };
}

export async function chatSummary(chatId: string) {
  const row = await db.waChat.findFirst({ where: { id: chatId, kind: "individual" }, select });
  if (!row) throw new PanelError("not_found");
  return summary(row, true);
}

/** Recuentos para las pestañas: propuestas pendientes de aprobación. */
export async function pendingProposalCount() {
  return db.waOutbox.count({ where: { status: "proposed", chat: { kind: "individual", storage: "full" } } });
}
