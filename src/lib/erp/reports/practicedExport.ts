import type { Locale } from "@/i18n/config";
import { col, date, text, type ExportCell, type ExportRow, type ExportSection, type ExportTable } from "@/lib/export/reportDoc";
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
  // Conservar valor y porcentaje como números. La nota queda contigua
  // al importe sólo si hay algún ajuste en las filas visibles.
  const hasAdjustment = [...view.rows, ...view.pending].some(r => r.adjusted);
  const columns = kinds.map((kind, i) => col(labels.headers[i]!, kind));
  if (hasAdjustment) columns.splice(8, 0, col(t("retAmountNote"), "text"));
  const row = (r: PracticedRow): ExportRow => ({
    cells: [
      date(r.dateIso), text(r.party), text(r.nit), text(labels.document(r)),
      text(labels.concept(r) + " · " + r.accountCode), exact(r.baseCents),
      { k: "pct", v: r.rate, precise: true, approximate: r.calculated }, exact(r.valorCents),
      ...(hasAdjustment ? [text(r.adjusted ? t("retAdjusted") : null)] : []),
      text(labels.origin(r)), text(labels.voucher(r)),
    ],
  });
  function summary(label: string, kind: ExportRow["kind"], value: number | null, base: number | null = null): ExportRow {
    return { kind, cells: [text(null), text(label), text(null), text(null), text(null),
      exact(base), text(null), exact(value), ...(hasAdjustment ? [text(null)] : []), text(null), text(null)] };
  }
  const rows = view.rows.map(row);
  const additionalTables: ExportTable[] = [];
  if (!view.count && view.filtered) {
    rows.push(summary(t("retNoResults"), "heading", null));
  } else if (rows.length || view.pending.length) {
    for (const subtotal of view.subtotals) {
      rows.push(summary(t("retSubtotal") + " · " + subtotal.label, "subtotal", subtotal.valorCents, subtotal.baseCents));
    }
    rows.push(summary(t(view.filtered ? "retFiltered" : "retTotal"), "total", view.total.valorCents, view.total.baseCents));
    if (view.pending.length) {
      rows.push(summary(t("retPending"), "heading", null));
      for (const doc of view.pending) rows.push(row(doc));
    }
  } else if (view.movements.length) {
    rows.push(summary(t(view.filtered ? "retNoMatchingHeld" : "retEmpty"), "heading", null));
  }
  if (view.movements.length) {
    const movementKinds = ["date", "text", "text", "text", "text", "money"] as const;
    additionalTables.push({
      title: t("retMovements"), wrapCells: true, redColumns: [],
      columns: movementKinds.map((kind, i) => col(labels.movementHeaders[i]!, kind)),
      rows: [
        ...view.movements.map((r) => ({ cells: [
          date(r.dateIso), text(r.party), text(r.nit), text(labels.movementOrigin(r)), text(labels.voucher(r)), exact(r.valorCents),
        ] })),
        { kind: "total", cells: [text(null), text(t(view.filtered ? "retOtherFiltered" : "retOtherTotal")),
          text(null), text(null), text(null), exact(view.movementTotal)] },
      ],
    });
  }
  if (!view.empty) {
    const keys = Object.keys(view.comparison);
    const warnings = ["retDifferenceHint", "retUnresolvedHint"].filter(key => view.notes.includes(key));
    additionalTables.push({
      title: t("retReconcile"),
      note: warnings.map(t).join(" ") || undefined,
      redColumns: keys.flatMap((k, i) => (k === "retDocDiff" && view.comparison.retDocDiff !== 0) || k === "retUnresolved" ? [i] : []),
      columns: keys.map((key) => col(t(key), "money")),
      rows: [{ kind: "total", cells: Object.values(view.comparison).map(exact) }],
    });
  }
  return {
    title: t("tile_" + section.family),
    wrapCells: true,
    redColumns: [],
    columns,
    rows,
    additionalTables,
    note: view.notes.filter((key) => key !== "retDifferenceHint" && key !== "retUnresolvedHint").map((key) => t(key)).join(" "),
  };
}
