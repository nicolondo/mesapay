/**
 * Composición de los dos reportes de impuestos: lee con `taxesQueries.ts`
 * y calcula con los módulos puros. Lo comparten la página y la ruta API
 * para que pantalla y JSON/CSV salgan de la misma cifra.
 */
import { practicedReport } from "./practicedReport";
import { ledgerFacts } from "./taxesDrill";
import type { ReportPeriod } from "./period";
import { taxPeriodRanges } from "./taxesPeriod";
import { buildTaxCross, type CrossRow } from "./taxesCross";
import { buildTaxesDetail } from "./taxesDetail";
import { aggregateDocumentTaxes, hasTaxHeader, type DocumentTaxes } from "./taxesDocuments";
import {
  buildTaxAccountReport,
  RETENTION_PREFIXES,
  TAX_ACCOUNT_PREFIXES,
  type TaxAccountReport,
} from "./taxesModel";
import {
  loadCreditNoteTaxDocs,
  loadCurrentSalesTax,
  loadExpenseTaxDocs,
  loadPurchaseTaxDocs,
  loadRefundsCents,
  loadRetentionConceptRows,
  loadSaleTaxDocs,
  loadSupplierCreditNoteTaxDocs,
  loadTaxAccounts,
  loadTaxCutoffHour,
  loadTaxLedgerLines,
  type RetentionConceptRow,
} from "./taxesQueries";

export type TaxesReport = {
  documental: DocumentTaxes;
  book: TaxAccountReport;
  cross: CrossRow[];
  /** Centavos. */
  stats: { generados: number; ivaGenerado: number; incGenerado: number };
};

function conceptMaps(concepts: readonly RetentionConceptRow[]) {
  const conceptKindByCode = new Map<string, string>();
  const conceptsByCode = new Map<string, { kind: string; name: string }>();
  for (const c of concepts) {
    if (!conceptKindByCode.has(c.accountCode)) conceptKindByCode.set(c.accountCode, c.kind);
    // Con varios conceptos sobre la misma cuenta gana el ACTIVO (es el que
    // liquida); si ninguno está activo, el primero por nombre.
    const prev = conceptsByCode.get(c.accountCode);
    if (!prev || c.active) conceptsByCode.set(c.accountCode, { kind: c.kind, name: c.name });
  }
  return { conceptKindByCode, conceptsByCode, codes: [...conceptKindByCode.keys()] };
}

/** Impuestos del período: documental + libro + cruce. */
export async function loadTaxesReport(
  restaurantId: string,
  period: ReportPeriod,
): Promise<TaxesReport> {
  const [concepts, cutoffHour] = await Promise.all([loadRetentionConceptRows(restaurantId), loadTaxCutoffHour(restaurantId)]);
  // Cada documento en el día en que lo asienta el motor (ver `taxesPeriod.ts`).
  const { business: biz, calendar: cal } = taxPeriodRanges(period, cutoffHour);
  const { conceptKindByCode, codes } = conceptMaps(concepts);
  const [sales, purchases, expenses, creditNotes, refundsCents, currentTax, accounts, lines, supplierCreditNotes] =
    await Promise.all([
      loadSaleTaxDocs(restaurantId, biz.from, biz.to),
      loadPurchaseTaxDocs(restaurantId, biz.from, biz.to),
      loadExpenseTaxDocs(restaurantId, cal.from, cal.to),
      loadCreditNoteTaxDocs(restaurantId, period.desde, period.hasta),
      loadRefundsCents(restaurantId, biz.from, biz.to),
      loadCurrentSalesTax(restaurantId),
      loadTaxAccounts(restaurantId, TAX_ACCOUNT_PREFIXES, codes),
      loadTaxLedgerLines(restaurantId, cal.from, cal.to, TAX_ACCOUNT_PREFIXES, codes),
      loadSupplierCreditNoteTaxDocs(restaurantId, { calendar: cal, business: biz }),
    ]);
  const documental = aggregateDocumentTaxes({
    sales,
    purchases,
    expenses,
    refundsCents,
    currentTax,
    creditNotes,
    supplierCreditNotes,
  });
  const book = buildTaxAccountReport(lines, accounts, { conceptKindByCode });
  const cross = buildTaxCross(documental, book);
  return {
    documental,
    book,
    cross,
    stats: {
      generados: documental.totals.generadosCents,
      ivaGenerado: documental.totals.ivaGeneradoCents,
      incGenerado: documental.totals.incGeneradoCents,
    },
  };
}

/** Impuestos detallados: documento por documento. */
export async function loadTaxesDetailReport(
  restaurantId: string,
  period: ReportPeriod,
  onlyRetentions = false,
) {
  const [concepts, cutoffHour] = await Promise.all([loadRetentionConceptRows(restaurantId), loadTaxCutoffHour(restaurantId)]);
  const { business: biz, calendar: cal } = taxPeriodRanges(period, cutoffHour);
  const { conceptsByCode, conceptKindByCode, codes } = conceptMaps(concepts);
  const [sales, purchases, expenses, creditNotes, accounts, ledgerLines] = await Promise.all([
    onlyRetentions ? [] : loadSaleTaxDocs(restaurantId, biz.from, biz.to),
    loadPurchaseTaxDocs(restaurantId, biz.from, biz.to, { includeStored: true }),
    loadExpenseTaxDocs(restaurantId, cal.from, cal.to, { includeStored: true }),
    onlyRetentions ? [] : loadCreditNoteTaxDocs(restaurantId, period.desde, period.hasta),
    loadTaxAccounts(restaurantId, RETENTION_PREFIXES, codes),
    loadTaxLedgerLines(restaurantId, cal.from, cal.to, RETENTION_PREFIXES, codes),
  ]);
  const ledger = ledgerFacts(ledgerLines, accounts, conceptKindByCode);
  const practiced = await practicedReport(restaurantId, period, { expenses, purchases }, ledger, cutoffHour, accounts);
  const detail = buildTaxesDetail({
    sales, purchases, expenses: expenses.filter(hasTaxHeader), ledgerLines, accounts, conceptsByCode, creditNotes,
  });
  const practicadas = Object.values(practiced).flatMap((section) => section.rows)
    .sort((a, b) => a.dateIso.localeCompare(b.dateIso) || a.key.localeCompare(b.key));
  return { ...detail, practicadas, practiced };
}
