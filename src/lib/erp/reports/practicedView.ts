import { stableSortRows, type TableSort } from "@/lib/tableSort";
import type { Locale } from "@/i18n/config";
import type { PracticedRow, PracticedSection } from "./practicedRetentions";

export const practicedColumns = ["date", "supplier", "concept"] as const;
export type PracticedSort = TableSort<(typeof practicedColumns)[number]>;
export type PracticedFilter = { search: string; sort: PracticedSort };
type T = (key: string) => string;

/** El nombre de cuenta es una referencia, nunca un concepto inferido de
 * las tarifas de hoy. Los datos de la foto prevalecen sobre el catálogo. */
export function practicedLabels(t: T, rep: T, source: T) {
  return {
    headers: [rep("colDate"), t("retSupplier"), t("colNit"), t("colDocument"),
      t("retConcept"), t("colBase"), t("retRate"), t("retAmount"), rep("colSource"), rep("colVoucher")],
    concept: (r: PracticedRow) => r.conceptName || (r.accountName ? t("retAccount") + " · " + r.accountName : t("retNoConcept")),
    document: (r: PracticedRow) => r.document ? (r.internal ? t("retInternal") + " · " : "") + r.document : t("retNoDoc"),
    voucher: (r: PracticedRow) => r.entryId ? r.voucher ?? rep("unnumbered") : t("retUnlinked"),
    origin: (r: PracticedRow) => [
      r.source === "manual" ? t("retManual") : source(r.source),
      r.voided && rep("voided"), r.reversal && t("retReversal"), r.mismatch && t("retReview"),
      r.headerMismatch && t("retHeaderMismatch"), r.baseCents === null && t("retNoBase"),
    ].filter(Boolean).join(" · "),
  };
}

function fold(s: string) {
  return s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
}

function totals(rows: PracticedRow[]) {
  return {
    valorCents: rows.reduce((s, r) => s + r.valorCents, 0),
    baseCents: rows.some((r) => r.baseCents !== null) ? rows.reduce((s, r) => s + (r.baseCents ?? 0), 0) : null,
  };
}

/** La búsqueda limita filas y subtotales. La conciliación siempre compara
 * las cifras de todo el período, también al exportar una búsqueda. */
export function practicedView(section: PracticedSection, filter: PracticedFilter, locale: Locale, concept: (r: PracticedRow) => string) {
  const query = fold(filter.search);
  const digits = query.replace(/[.\s-]/g, "");
  const byDate = (a: PracticedRow, b: PracticedRow) => a.dateIso.localeCompare(b.dateIso) || a.key.localeCompare(b.key);
  const select = (list: PracticedRow[]) => stableSortRows(
    list.filter((r) => !query || fold(r.party ?? "").includes(query) ||
      (!!digits && fold(r.nit ?? "").replace(/[.\s-]/g, "").includes(digits))),
    filter.sort, (r, column) => column === "supplier" ? r.party : column === "concept" ? concept(r) : r.dateIso.slice(0, 10),
    byDate, byDate, { locale },
  );
  const rows = select(section.rows);
  const pending = select(section.pending);
  const groups = new Map<string, PracticedRow[]>();
  for (const r of rows) {
    const label = concept(r);
    const group = groups.get(label);
    if (group) group.push(r);
    else groups.set(label, [r]);
  }
  const detail = totals(section.rows).valorCents;
  return {
    rows, pending,
    subtotals: [...groups].map(([label, group]) => ({ label, ...totals(group) })),
    total: totals(rows),
    filtered: !!query,
    comparison: {
      retDetail: detail, colBookShort: section.bookCents, retBookDiff: detail - section.bookCents,
      colDocs: section.docCents, retDocDiff: section.bookCents - section.docCents,
    },
    notes: [
      [...rows, ...pending].some((r) => r.calculated) && "retEffective",
      rows.some((r) => r.baseCents === null) && "retMissing",
      section.pending.length > 0 && "retPendingNote",
    ].filter((key): key is string => !!key),
  };
}
