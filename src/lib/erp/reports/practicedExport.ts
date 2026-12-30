import type { Locale } from "@/i18n/config";
import { col, date, text, type ExportCell, type ExportRow, type ExportSection } from "@/lib/export/reportDoc";
import type { PracticedRow, PracticedSection } from "./practicedRetentions";
import { practicedLabels, practicedView, type PracticedFilter } from "./practicedView";

type T = (key: string) => string;
const exact = (cents: number | null): ExportCell => ({ k: "money", cents, showCents: cents !== null && cents % 100 !== 0 });

export function practicedExport(
  section: PracticedSection, locale: Locale, t: T, rep: T, source: T,
  filter: PracticedFilter = { search: "", sort: null },
): ExportSection {
  const labels = practicedLabels(t, rep, source);
  const view = practicedView(section, filter, locale, labels.concept);
  const kinds = ["date", "text", "text", "text", "text", "money", "pct", "money", "text", "text"] as const;
  const row = (r: PracticedRow): ExportRow => ({
    cells: [
      date(r.dateIso), text(r.party), text(r.nit), text(labels.document(r)),
      text(labels.concept(r) + " · " + r.accountCode), exact(r.baseCents),
      { k: "pct", v: r.rate, precise: true, approximate: r.calculated }, exact(r.valorCents),
      text(labels.origin(r)), text(labels.voucher(r)),
    ],
  });
  function summary(label: string, kind: ExportRow["kind"], value: number | null, base: number | null = null): ExportRow {
    return { kind, cells: [text(null), text(label), text(null), text(null), text(null),
      exact(base), text(null), exact(value), text(null), text(null)] };
  }
  const rows = view.rows.map(row);
  if (rows.length || section.pending.length || view.filtered) {
    for (const subtotal of view.subtotals) {
      rows.push(summary(t("retSubtotal") + " · " + subtotal.label, "subtotal", subtotal.valorCents, subtotal.baseCents));
    }
    rows.push(summary(t(view.filtered ? "retFiltered" : "retTotal"), "total", view.total.valorCents, view.total.baseCents));
    rows.push(summary(t("retReconcile"), "heading", null));
    for (const [key, value] of Object.entries(view.comparison)) rows.push(summary(t(key), "subtotal", value));
    if (view.pending.length) {
      rows.push(summary(t("retPending"), "heading", null));
      for (const doc of view.pending) rows.push(row(doc));
    }
  }
  return {
    title: t("tile_" + section.family),
    wrapCells: true,
    columns: kinds.map((kind, i) => col(labels.headers[i]!, kind)),
    rows,
    note: view.notes.map((key) => t(key)).join(" "),
  };
}
