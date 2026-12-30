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
  const movementOrigin = (r: PracticedRow) => [
    r.source === "manual" ? t("retManual") : source(r.source),
    r.voided && rep("voided"), r.reversal && t("retReversal"), r.mismatch && t("retReview"),
  ].filter(Boolean).join(" · ");
  return {
    headers: [rep("colDate"), t("retSupplier"), t("colNit"), t("colDocument"),
      t("retConcept"), t("colBase"), t("retRate"), t("retAmount"), rep("colSource"), rep("colVoucher")],
    movementHeaders: [rep("colDate"), t("colParty"), t("colNit"), rep("colSource"), rep("colVoucher"), t("colValue")],
    movementOrigin,
    concept: (r: PracticedRow) => r.conceptName || (r.accountName ? t("retAccount") + " · " + r.accountName : t("retNoConcept")),
    document: (r: PracticedRow) => r.document ? (r.internal ? t("retInternal") + " · " : "") + r.document
      : t(r.href ? "retNoNumber" : "retNoDoc"),
    voucher: (r: PracticedRow) => r.entryId ? r.voucher ?? rep("unnumbered") : t("retUnlinked"),
    origin: (r: PracticedRow) => [
      movementOrigin(r), r.adjusted && t("retAdjusted"),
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
  const select = (list: PracticedRow[], sort = filter.sort) => stableSortRows(
    list.filter((r) => !query || fold(r.party ?? "").includes(query) ||
      (!!digits && fold(r.nit ?? "").replace(/[.\s-]/g, "").includes(digits))),
    sort, (r, column) => column === "supplier" ? r.party : column === "concept" ? concept(r) : r.dateIso.slice(0, 10),
    byDate, byDate, { locale },
  );
  const rows = select(section.rows);
  const pending = select(section.pending);
  const movements = select(section.movements, filter.sort?.column === "concept" ? null : filter.sort);
  const groups = new Map<string, PracticedRow[]>();
  for (const r of rows) {
    const label = concept(r);
    const group = groups.get(label);
    if (group) group.push(r);
    else groups.set(label, [r]);
  }
  const retained = totals(section.rows).valorCents;
  const difference = retained - section.docCents;
  // Con el original borrado tampoco se conoce su origen. No atribuir a una
  // compra una reversa que podría ser de pago. Destacar su importe incluso
  // cuando Retenido − documentos da cero y aunque la búsqueda la oculte.
  const unresolved = section.movements.filter(r => r.reversal && r.mismatch);
  const count = rows.length + pending.length + movements.length;
  return {
    rows, pending, movements, count,
    subtotals: [...groups].map(([label, group]) => ({ label, ...totals(group) })),
    total: totals(rows),
    movementTotal: totals(movements).valorCents,
    filtered: !!query,
    empty: !section.rows.length && !section.movements.length && !section.pending.length,
    comparison: {
      retTotal: retained, retOther: totals(section.movements).valorCents, retBook: section.bookCents,
      retDocs: section.docCents, retDocDiff: difference,
      ...(unresolved.length && { retUnresolved: totals(unresolved).valorCents }),
    },
    notes: [
      difference !== 0 && "retDifferenceHint",
      unresolved.length > 0 && "retUnresolvedHint",
      [...rows, ...pending].some((r) => r.calculated) && "retEffective",
      rows.some((r) => r.baseCents === null) && "retMissing",
      pending.length > 0 && "retPendingNote",
    ].filter((key): key is string => !!key),
  };
}
