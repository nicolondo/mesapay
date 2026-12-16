/**
 * Exportación del reporte «Notas crédito de proveedores» (Excel y PDF con la
 * capa común `@/lib/export`), con los mismos filtros de la pantalla:
 * resumen por tipo (con total), por mes, por proveedor, por acuerdo y el
 * detalle de notas, cada uno en su hoja o sección. La nota del reporte (qué
 * es «Valor» y qué cuentas validar con el contador) va en el resumen.
 */
import { SUPPLIER_CREDIT_NOTE_KINDS, KIND_LABEL_KEY } from "../supplierCreditNotes";
import { col, date, int, money, text, type ExportDoc } from "@/lib/export/reportDoc";
import type { ReportPeriod } from "./period";
import type { SupplierCreditReport } from "./supplierCreditReport";
import type { SupplierCreditNoteKind } from "../supplierCreditNotes";

type Tr = (key: string, values?: Record<string, string | number>) => string;

export type SupplierCreditDocContext = {
  /** Traductor del namespace `opSupplierCredit`. */
  t: Tr;
  period: ReportPeriod;
  /** Período ya formateado para la cabecera. */
  periodText: string;
  filters: { supplierName: string | null; kind: SupplierCreditNoteKind | null };
  /** «nov 2026» para `2026-11`, como la columna Mes de la pantalla. */
  monthLabel: (month: string) => string;
};

export function supplierCreditDoc(report: SupplierCreditReport, ctx: SupplierCreditDocContext): ExportDoc {
  const { t } = ctx;
  const kindLabel = (k: SupplierCreditNoteKind) => t(KIND_LABEL_KEY[k]);
  const byKindCols = SUPPLIER_CREDIT_NOTE_KINDS.map((k) => col(kindLabel(k), "money"));
  return {
    fileBase: `notas-credito-proveedores-${ctx.period.desde}-a-${ctx.period.hasta}`,
    title: t("reportTitle"),
    period: ctx.periodText,
    filters: [
      ...(ctx.filters.supplierName ? [{ label: t("filterSupplier"), value: ctx.filters.supplierName }] : []),
      ...(ctx.filters.kind ? [{ label: t("filterKind"), value: kindLabel(ctx.filters.kind) }] : []),
    ],
    sections: [
      {
        title: t("sheetSummary"),
        note: t("reportNote"),
        columns: [col(t("colKind"), "text"), col(t("colCount"), "int"), col(t("colBase"), "money"), col(t("colIva"), "money"), col(t("colTotal"), "money")],
        // Sin notas en el período: encabezados y «sin datos», no una tabla de ceros.
        rows: report.totals.count
          ? [
              ...report.byKind.map((k) => ({ cells: [text(kindLabel(k.kind)), int(k.count), money(k.baseCents), money(k.ivaCents), money(k.totalCents)] })),
              {
                kind: "total" as const,
                cells: [text(t("totalLabel")), int(report.totals.count), money(report.totals.baseCents), money(report.totals.ivaCents), money(report.totals.totalCents)],
              },
            ]
          : [],
      },
      {
        title: t("colMonth"),
        columns: [col(t("colMonth"), "text"), ...byKindCols, col(t("colTotal"), "money")],
        rows: report.byMonth.map((m) => ({ cells: [text(ctx.monthLabel(m.month)), ...SUPPLIER_CREDIT_NOTE_KINDS.map((k) => money(m.byKind[k])), money(m.totalCents)] })),
      },
      {
        title: t("sheetSuppliers"),
        columns: [col(t("colSupplier"), "text"), col(t("colTaxId"), "text"), col(t("colCount"), "int"), ...byKindCols, col(t("colTotal"), "money")],
        rows: report.bySupplier.map((s) => ({
          cells: [text(s.name), text(s.taxId), int(s.count), ...SUPPLIER_CREDIT_NOTE_KINDS.map((k) => money(s.byKind[k])), money(s.totalCents)],
        })),
      },
      {
        title: t("sheetAgreements"),
        columns: [col(t("colSupplier"), "text"), col(t("colAgreement"), "text"), col(t("colCount"), "int"), col(t("colBase"), "money"), col(t("colTotal"), "money")],
        rows: report.byAgreement.map((a) => ({ cells: [text(a.supplierName), text(a.agreement ?? t("noAgreement")), int(a.count), money(a.baseCents), money(a.totalCents)] })),
      },
      {
        title: t("sheetNotes"),
        columns: [
          col(t("colDate"), "date"),
          col(t("colNumber"), "text"),
          col(t("colSupplier"), "text"),
          col(t("colTaxId"), "text"),
          col(t("colKind"), "text"),
          col(t("colAgreement"), "text"),
          col(t("colBase"), "money"),
          col(t("colIva"), "money"),
          col(t("colInc"), "money"),
          col(t("colTotal"), "money"),
        ],
        labelColumn: 2,
        rows: report.rows.map((r) => ({
          cells: [date(r.date), text(r.number), text(r.supplierName), text(r.supplierTaxId), text(kindLabel(r.kind)), text(r.agreement), money(r.baseCents), money(r.ivaCents), money(r.incCents), money(r.totalCents)],
        })),
      },
    ],
  };
}
