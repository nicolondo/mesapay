// Libro de comprobantes: filtros de URL + paginación por cursor (keyset).
//
// Orden del libro: fecha desc → número de comprobante desc (los sin numerar
// al final del día) → creación desc → id desc. El cursor codifica esa tupla
// y el `where` de la página siguiente la reproduce en SQL, así que cada
// tanda recorre EXACTAMENTE el mismo conjunto filtrado (patrón de zenith:
// búsqueda server-side sobre todo el libro, no sobre lo ya cargado).
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { getAccountingConfig, isMonthClosed } from "./cierre";
import { canMutateManual, canReverse, monthOf } from "./journalManual";
import { centsToNumber, lineCentsToNumbers } from "./ledgerCents";
import {
  ENTRIES_SORT_MAX,
  decodeOffsetCursor,
  encodeOffsetCursor,
  sortEntryRows,
  type EntrySortColumn,
  type EntrySortOptions,
} from "./entriesSort";
import type { TableSort } from "@/lib/tableSort";

export const ENTRIES_PAGE_SIZE = 50;
export const ENTRIES_PAGE_MAX = 200;

export type EntriesParams = {
  desde?: string | null;
  hasta?: string | null;
  q?: string | null;
};

export type EntriesCursor = {
  date: string;
  voucherNumber: number | null;
  createdAt: string;
  id: string;
};

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

/** "YYYY-MM-DD" → inicio del día (UTC); null si no es una fecha válida. */
export function parseYmd(v: string | null | undefined): Date | null {
  if (!v || !YMD_RE.test(v)) return null;
  const d = new Date(`${v}T00:00:00.000Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Filtro base del libro (fechas inclusivas + búsqueda por número o texto). */
export function buildEntriesWhere(
  restaurantId: string,
  params: EntriesParams,
): Prisma.JournalEntryWhereInput {
  const where: Prisma.JournalEntryWhereInput = { restaurantId };
  const from = parseYmd(params.desde);
  const to = parseYmd(params.hasta);
  if (from || to) {
    where.date = {
      ...(from && { gte: from }),
      // `hasta` inclusivo: hasta el último instante del día.
      ...(to && { lt: new Date(to.getTime() + 86_400_000) }),
    };
  }
  const q = (params.q ?? "").trim();
  if (q) {
    if (/^#?\d{1,9}$/.test(q)) {
      where.voucherNumber = Number(q.replace("#", ""));
    } else {
      where.memo = { contains: q, mode: "insensitive" };
    }
  }
  return where;
}

/** Condición "después del cursor" en el orden del libro. */
export function buildCursorWhere(c: EntriesCursor): Prisma.JournalEntryWhereInput {
  const date = new Date(c.date);
  const createdAt = new Date(c.createdAt);
  const tie: Prisma.JournalEntryWhereInput = {
    OR: [
      { createdAt: { lt: createdAt } },
      { createdAt, id: { lt: c.id } },
    ],
  };
  const sameDate: Prisma.JournalEntryWhereInput =
    c.voucherNumber != null
      ? {
          date,
          OR: [
            { voucherNumber: { lt: c.voucherNumber } },
            { voucherNumber: null },
            { voucherNumber: c.voucherNumber, ...tie },
          ],
        }
      : { date, voucherNumber: null, ...tie };
  return { OR: [{ date: { lt: date } }, sameDate] };
}

export const ENTRIES_ORDER: Prisma.JournalEntryOrderByWithRelationInput[] = [
  { date: "desc" },
  { voucherNumber: { sort: "desc", nulls: "last" } },
  { createdAt: "desc" },
  { id: "desc" },
];

export function encodeCursor(c: EntriesCursor): string {
  return Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
}

export function decodeCursor(raw: string | null | undefined): EntriesCursor | null {
  if (!raw) return null;
  try {
    const j = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (
      typeof j?.date !== "string" ||
      typeof j?.createdAt !== "string" ||
      typeof j?.id !== "string" ||
      !(j.voucherNumber === null || typeof j.voucherNumber === "number")
    ) {
      return null;
    }
    if (Number.isNaN(new Date(j.date).getTime()) || Number.isNaN(new Date(j.createdAt).getTime())) {
      return null;
    }
    return { date: j.date, voucherNumber: j.voucherNumber, createdAt: j.createdAt, id: j.id };
  } catch {
    return null;
  }
}

export type EntryListItem = {
  id: string;
  date: string;
  voucherNumber: number | null;
  source: string;
  memo: string | null;
  thirdPartyName: string | null;
  thirdPartyTaxId: string | null;
  status: string;
  annulledAt: string | null;
  reversalOfId: string | null;
  /** Σ débitos (= Σ créditos en un asiento cuadrado). */
  totalCents: number;
  lineCount: number;
};

export type ListEntriesParams = EntriesParams & {
  /** Opaco: el `nextCursor` de la tanda anterior, tal cual. */
  cursor?: string | null;
  limit?: number | null;
  sort?: TableSort<EntrySortColumn> | null;
  /** Idioma y etiquetas de origen del operador (orden de texto y de «Origen»). */
  sortOptions?: EntrySortOptions;
};

export type ListEntriesResult = {
  entries: EntryListItem[];
  nextCursor: string | null;
  total: number;
  /** false = se pidió un orden pero el conjunto supera `ENTRIES_SORT_MAX`: va en el orden del libro. */
  sortApplied: boolean;
};

function mapEntryRow(e: {
  id: string;
  date: Date;
  voucherNumber: number | null;
  source: string;
  memo: string | null;
  thirdPartyName: string | null;
  thirdPartyTaxId: string | null;
  status: string;
  annulledAt: Date | null;
  reversalOfId: string | null;
  createdAt: Date;
  lines: { debitCents: Parameters<typeof centsToNumber>[0] }[];
}): EntryListItem {
  return {
    id: e.id,
    date: e.date.toISOString(),
    voucherNumber: e.voucherNumber,
    source: e.source,
    memo: e.memo,
    thirdPartyName: e.thirdPartyName,
    thirdPartyTaxId: e.thirdPartyTaxId,
    status: e.status,
    annulledAt: e.annulledAt ? e.annulledAt.toISOString() : null,
    reversalOfId: e.reversalOfId,
    totalCents: e.lines.reduce((s, l) => s + centsToNumber(l.debitCents), 0),
    lineCount: e.lines.length,
  };
}

/**
 * Una tanda del libro + cursor de la siguiente + total del conjunto filtrado.
 * Con orden por columna: ordena el conjunto filtrado completo y pagina sobre
 * ese orden fijo (ver entriesSort.ts); sin orden, el cursor por llave.
 */
export async function listEntries(
  restaurantId: string,
  params: ListEntriesParams,
): Promise<ListEntriesResult> {
  const base = buildEntriesWhere(restaurantId, params);
  const limit = Math.min(
    Math.max(1, Math.floor(params.limit ?? ENTRIES_PAGE_SIZE)),
    ENTRIES_PAGE_MAX,
  );
  const sort = params.sort ?? null;

  if (sort) {
    const total = await db.journalEntry.count({ where: base });
    if (total <= ENTRIES_SORT_MAX) {
      const offset = decodeOffsetCursor(params.cursor) ?? 0;
      // Más allá del final (cursor viejo o manipulado): nada que traer ni ordenar.
      if (offset >= total) return { entries: [], nextCursor: null, total, sortApplied: true };
      const [light, sums] = await Promise.all([
        db.journalEntry.findMany({
          where: base,
          select: {
            id: true,
            date: true,
            voucherNumber: true,
            thirdPartyName: true,
            memo: true,
            source: true,
            createdAt: true,
          },
        }),
        sort.column === "total"
          ? db.journalLine.groupBy({
              by: ["entryId"],
              where: { entry: base },
              _sum: { debitCents: true },
            })
          : Promise.resolve([] as { entryId: string; _sum: { debitCents: bigint | null } }[]),
      ]);
      const totals = new Map(sums.map((x) => [x.entryId, centsToNumber(x._sum.debitCents ?? BigInt(0))]));
      const sorted = sortEntryRows(
        light.map((e) => ({ ...e, totalCents: totals.get(e.id) ?? 0 })),
        sort,
        params.sortOptions,
      );
      const pageIds = sorted.slice(offset, offset + limit).map((r) => r.id);
      const details = pageIds.length
        ? await db.journalEntry.findMany({
            where: { id: { in: pageIds } },
            include: { lines: { select: { debitCents: true } } },
          })
        : [];
      const byId = new Map(details.map((e) => [e.id, e]));
      const next = offset + pageIds.length;
      return {
        entries: pageIds.flatMap((id) => {
          const e = byId.get(id);
          return e ? [mapEntryRow(e)] : [];
        }),
        nextCursor: pageIds.length > 0 && next < sorted.length ? encodeOffsetCursor(next) : null,
        total: sorted.length,
        sortApplied: true,
      };
    }
  }

  const cursor = decodeCursor(params.cursor);
  const where: Prisma.JournalEntryWhereInput = cursor
    ? { AND: [base, buildCursorWhere(cursor)] }
    : base;
  const [rows, total] = await Promise.all([
    db.journalEntry.findMany({
      where,
      orderBy: ENTRIES_ORDER,
      take: limit + 1,
      include: { lines: { select: { debitCents: true } } },
    }),
    db.journalEntry.count({ where: base }),
  ]);
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  return {
    entries: page.map(mapEntryRow),
    nextCursor:
      hasMore && last
        ? encodeCursor({
            date: last.date.toISOString(),
            voucherNumber: last.voucherNumber,
            createdAt: last.createdAt.toISOString(),
            id: last.id,
          })
        : null,
    total,
    sortApplied: sort === null,
  };
}

// ── Detalle ─────────────────────────────────────────────────────────────────

export type EntryDetailLine = {
  id: string;
  accountCode: string;
  accountName: string;
  costCenterId: string | null;
  costCenterName: string | null;
  debitCents: number;
  creditCents: number;
  memo: string | null;
};

export type EntryDetail = {
  id: string;
  date: string;
  voucherNumber: number | null;
  source: string;
  memo: string | null;
  thirdPartyName: string | null;
  thirdPartyTaxId: string | null;
  status: string;
  annulledAt: string | null;
  createdAt: string;
  /** Si este comprobante es una reversa: el original (si todavía existe). */
  reversalOf: { id: string; voucherNumber: number | null } | null;
  reversalOfId: string | null;
  /** Si este comprobante fue reversado: la reversa. */
  reversedBy: { id: string; voucherNumber: number | null } | null;
  lines: EntryDetailLine[];
  totalDebitCents: number;
  totalCreditCents: number;
  balanced: boolean;
  monthClosed: boolean;
  canEdit: boolean;
  canDelete: boolean;
  canReverse: boolean;
};

/** Comprobante con líneas (ordenadas por código), nombres y permisos. */
export async function loadEntryDetail(
  restaurantId: string,
  entryId: string,
): Promise<EntryDetail | null> {
  const stored = await db.journalEntry.findFirst({
    where: { id: entryId, restaurantId },
    include: {
      lines: {
        orderBy: { accountCode: "asc" },
        include: { costCenter: { select: { name: true } } },
      },
    },
  });
  if (!stored) return null;
  const entry = { ...stored, lines: stored.lines.map(lineCentsToNumbers) };
  const [cfg, accounts, reversalOf, reversedBy] = await Promise.all([
    getAccountingConfig(restaurantId),
    db.ledgerAccount.findMany({
      where: { restaurantId, code: { in: [...new Set(entry.lines.map((l) => l.accountCode))] } },
      select: { code: true, name: true },
    }),
    entry.reversalOfId
      ? db.journalEntry.findFirst({
          where: { id: entry.reversalOfId, restaurantId },
          select: { id: true, voucherNumber: true },
        })
      : Promise.resolve(null),
    db.journalEntry.findFirst({
      where: { restaurantId, reversalOfId: entry.id },
      select: { id: true, voucherNumber: true },
    }),
  ]);
  const nameByCode = new Map(accounts.map((a) => [a.code, a.name]));
  const totalDebitCents = entry.lines.reduce((s, l) => s + l.debitCents, 0);
  const totalCreditCents = entry.lines.reduce((s, l) => s + l.creditCents, 0);
  const mutable = canMutateManual(entry, cfg.closedThrough).ok;
  return {
    id: entry.id,
    date: entry.date.toISOString(),
    voucherNumber: entry.voucherNumber,
    source: entry.source,
    memo: entry.memo,
    thirdPartyName: entry.thirdPartyName,
    thirdPartyTaxId: entry.thirdPartyTaxId,
    status: entry.status,
    annulledAt: entry.annulledAt ? entry.annulledAt.toISOString() : null,
    createdAt: entry.createdAt.toISOString(),
    reversalOf,
    reversalOfId: entry.reversalOfId,
    reversedBy,
    lines: entry.lines.map((l) => ({
      id: l.id,
      accountCode: l.accountCode,
      accountName: nameByCode.get(l.accountCode) ?? "—",
      costCenterId: l.costCenterId,
      costCenterName: l.costCenter?.name ?? null,
      debitCents: l.debitCents,
      creditCents: l.creditCents,
      memo: l.memo,
    })),
    totalDebitCents,
    totalCreditCents,
    balanced: totalDebitCents === totalCreditCents,
    monthClosed: isMonthClosed(cfg.closedThrough, monthOf(entry.date)),
    canEdit: mutable,
    canDelete: mutable,
    canReverse: canReverse(entry, cfg.closedThrough).ok,
  };
}
