/**
 * Composición del DESPLIEGUE de impuestos: lee con `taxesQueries.ts` (lo
 * mismo que el reporte de siempre) y `taxesDrillQueries.ts` (lo que el
 * despliegue y las revisiones necesitan además) y calcula con los módulos
 * puros. Lo comparten la página y la API de auxiliares para que el nivel 3
 * que se abre diga exactamente lo mismo que los niveles 1 y 2 en pantalla.
 *
 * PERÍODO: cada documento cae en el día en que lo asienta el motor
 * (`taxPeriodRanges`, `taxesPeriod.ts`): ventas, compras y reembolsos por
 * DÍA DE NEGOCIO (Bogotá + hora de corte), gastos y el libro por día
 * calendario, notas crédito por su fecha fiscal. Así el documental y lo que
 * el libro asienta en el período son los mismos documentos.
 *
 * CACHÉ: la página arma los datos y los deja 60 s en memoria del proceso;
 * los auxiliares que se abren enseguida (API) salen de esa misma foto, así
 * no se repiten las consultas y la fila 3 suma lo que la fila 2 mostró.
 * Clave = comercio + período (nunca cruza comercios).
 */
import { docAuxRow, ledgerAuxRow, type AuxFlag, type AuxRow } from "./auxRows";
import { practicedReport } from "./practicedReport";
import type { PracticedReport } from "./practicedRetentions";
import type { ReportPeriod } from "./period";
import { taxPeriodRanges } from "./taxesPeriod";
import { runTaxChecks, type ChecksInput, type CheckResult } from "./taxesChecks";
import {
  buildTaxDrill,
  creditNoteFacts,
  expenseFacts,
  ledgerFacts,
  ORIGIN_SOURCE,
  purchaseFacts,
  refundFacts,
  salesFacts,
  selectAux,
  type DocFact,
  type DrillFacts,
  type RetentionConceptRate,
  type TaxDrill,
} from "./taxesDrill";
import {
  loadDianCreditNotes,
  loadDianInvoiceStates,
  loadDrillTenant,
  loadEngineEntries,
  loadEngineOrders,
  loadRetentionConceptsFull,
  loadSaleTaxTrendDocs,
  type DrillTenant,
} from "./taxesDrillQueries";
import { hasTaxHeader, type CurrentSalesTax, type ExpenseTaxInput } from "./taxesDocuments";
import { TAX_ACCOUNT_PREFIXES } from "./taxesModel";
import {
  loadCreditNoteTaxDocs,
  loadCurrentSalesTax,
  loadExpenseTaxDocs,
  loadPurchaseTaxDocs,
  loadRefundsCents,
  loadPendingPaymentSaleDocs,
  loadSaleTaxDocs,
  loadTaxAccounts,
  loadTaxCutoffHour,
  loadTaxLedgerLines,
} from "./taxesQueries";
import { engineDay, reconcileTaxes, type Reconciliation } from "./taxesReconcile";
import { buildTaxTrend, trendPeriods, type TaxTrend } from "./taxesTrend";

export type TaxesDrillBase = {
  period: ReportPeriod;
  tenant: DrillTenant;
  currentTax: CurrentSalesTax;
  facts: DrillFacts;
  practiced: PracticedReport;
  drill: TaxDrill;
  recon: Reconciliation;
  /** Entradas de las revisiones, sin la tendencia (la añade la página). */
  checksInput: ChecksInput;
};

/**
 * Hechos documentales de los orígenes que no son ventas ni compras: los
 * GASTOS con IVA, INC o retenciones (`loadExpenseTaxDocs`, por su fecha
 * contable), mapeados con `expenseFacts`. El árbol, la reconciliación
 * (fuente `expense`, por fecha contable) y las revisiones los tratan como
 * un origen más.
 */
function extraDocFacts(expenses: readonly ExpenseTaxInput[], rates: readonly RetentionConceptRate[]): DocFact[] {
  return expenseFacts(expenses, rates);
}

const CACHE_TTL_MS = 60_000;
const CACHE_MAX = 16;
const cache = new Map<string, { at: number; value: TaxesDrillBase }>();

function cacheKey(restaurantId: string, period: ReportPeriod) {
  return `${restaurantId}|${period.desde}|${period.hasta}`;
}

/** Datos del despliegue (niveles 1–3, reconciliación y entradas de las revisiones). */
export async function loadTaxesDrillBase(
  restaurantId: string,
  period: ReportPeriod,
  opts: { useCache?: boolean } = {},
): Promise<TaxesDrillBase> {
  const key = cacheKey(restaurantId, period);
  if (opts.useCache) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  }
  const value = await computeBase(restaurantId, period);
  cache.set(key, { at: Date.now(), value });
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  return value;
}

/** Sólo para tests. */
export function clearTaxesDrillCache() {
  cache.clear();
}

async function computeBase(restaurantId: string, period: ReportPeriod): Promise<TaxesDrillBase> {
  const [tenant, concepts] = await Promise.all([
    loadDrillTenant(restaurantId),
    loadRetentionConceptsFull(restaurantId),
  ]);
  const { business: biz, calendar: cal, fiscal } = taxPeriodRanges(period, tenant.cutoffHour);
  const conceptKindByCode = new Map<string, string>();
  for (const c of concepts) if (!conceptKindByCode.has(c.accountCode)) conceptKindByCode.set(c.accountCode, c.kind);
  const codes = [...conceptKindByCode.keys()];

  const [sales, purchases, allExpenses, creditNotes, refundsCents, currentTax, accounts, lines, engine, entries, dianCreditNotes, pendingPaymentSales] =
    await Promise.all([
      loadSaleTaxDocs(restaurantId, biz.from, biz.to),
      loadPurchaseTaxDocs(restaurantId, biz.from, biz.to, { includeStored: true }),
      // Gastos: FECHA contable dentro del período (el motor los asienta ese día).
      loadExpenseTaxDocs(restaurantId, cal.from, cal.to, { includeStored: true }),
      loadCreditNoteTaxDocs(restaurantId, period.desde, period.hasta),
      loadRefundsCents(restaurantId, biz.from, biz.to),
      loadCurrentSalesTax(restaurantId),
      loadTaxAccounts(restaurantId, TAX_ACCOUNT_PREFIXES, codes),
      loadTaxLedgerLines(restaurantId, cal.from, cal.to, TAX_ACCOUNT_PREFIXES, codes),
      loadEngineOrders(restaurantId, biz.from, biz.to, tenant),
      loadEngineEntries(restaurantId, cal.from, cal.to),
      loadDianCreditNotes(restaurantId, fiscal.from, fiscal.to),
      loadPendingPaymentSaleDocs(restaurantId, biz.from, biz.to),
    ]);
  const expenses = allExpenses.filter(hasTaxHeader);
  const rates = concepts.map((c) => ({ kind: c.kind, name: c.name, rateBps: c.rateBps, active: c.active }));

  const docs: DocFact[] = [
    ...salesFacts(sales),
    ...creditNoteFacts(creditNotes),
    ...refundFacts(refundsCents, sales, currentTax, `${period.hasta}T12:00:00.000Z`),
    ...purchaseFacts(purchases, rates),
    ...extraDocFacts(expenses, rates),
  ];
  const ledger = ledgerFacts(lines, accounts, conceptKindByCode);
  const facts = { docs, ledger };
  const recon = reconcileTaxes({
    period,
    cutoffHour: tenant.cutoffHour,
    docs,
    // Cortadas por día de negocio: lo que el motor asienta en el período son
    // los mismos documentos del documental.
    windowSaleFacts: salesFacts(sales),
    windowPurchaseFacts: purchaseFacts(purchases, rates),
    orders: engine.orders,
    ledger,
    entries,
  });
  const dianInvoices = await loadDianInvoiceStates(
    restaurantId,
    sales.map((s) => s.invoiceId),
  );
  const checksInput: ChecksInput = {
    recon,
    sales,
    purchases,
    expenses,
    docs,
    currentTax,
    purchaseIvaDeductible: tenant.purchaseIvaDeductible,
    concepts,
    uvtCents: tenant.uvtCents,
    cutoffHour: tenant.cutoffHour,
    entries,
    dianInvoices,
    dianCreditNotes,
    pendingPaymentSales,
  };
  const practiced = await practicedReport(restaurantId, period, { expenses: allExpenses, purchases }, ledger, tenant.cutoffHour, accounts);
  return { period, tenant, currentTax, facts, practiced, drill: buildTaxDrill(facts), recon, checksInput };
}

/** Tendencia de los últimos períodos del mismo tipo (documental, como las teselas). */
export async function loadTaxesTrend(restaurantId: string, period: ReportPeriod): Promise<TaxTrend> {
  const periods = trendPeriods(period);
  const first = periods[0]!;
  const cutoffHour = await loadTaxCutoffHour(restaurantId);
  const window = taxPeriodRanges({ desde: first.desde, hasta: period.hasta }, cutoffHour);
  const [currentTax, sales, purchases, expenses, creditNotes, ...refunds] = await Promise.all([
    loadCurrentSalesTax(restaurantId),
    loadSaleTaxTrendDocs(restaurantId, window.business.from, window.business.to),
    loadPurchaseTaxDocs(restaurantId, window.business.from, window.business.to),
    loadExpenseTaxDocs(restaurantId, window.calendar.from, window.calendar.to),
    loadCreditNoteTaxDocs(restaurantId, first.desde, period.hasta),
    ...periods.map((p) => {
      const r = taxPeriodRanges(p, cutoffHour).business;
      return loadRefundsCents(restaurantId, r.from, r.to);
    }),
  ]);
  return buildTaxTrend({
    buckets: periods.map((p, i) => ({ period: p, refundsCents: (refunds[i] as number | undefined) ?? 0 })),
    sales,
    purchases,
    expenses,
    creditNotes,
    currentTax,
    cutoffHour,
  });
}

/** Revisiones del período (con la tendencia si se pasa). */
export function taxChecks(base: TaxesDrillBase, trend?: TaxTrend): CheckResult[] {
  return runTaxChecks({ ...base.checksInput, trend: trend?.series });
}

/** Prefijo de los ids de las revisiones en la URL y en la API (`alerta-sinFactura`). */
export const CHECK_ID_PREFIX = "alerta-";

/**
 * Filas de auxiliar de un renglón: los documentos o líneas del libro de un
 * renglón de nivel 2 (o de «otros»), o las filas de una revisión. Los
 * documentos llevan el asiento del motor que los contabilizó y, si son
 * facturas electrónicas con problemas, su marca DIAN. null = id desconocido.
 */
export function auxRowsForNode(
  base: TaxesDrillBase,
  nodeId: string,
): { kind: "docs" | "ledger" | "check"; rows: AuxRow[] } | null {
  if (nodeId.startsWith(CHECK_ID_PREFIX)) {
    const key = nodeId.slice(CHECK_ID_PREFIX.length);
    const check = taxChecks(base).find((c) => c.key === key);
    return check ? { kind: "check", rows: check.rows } : null;
  }
  const sel = selectAux(base.facts, nodeId);
  if (!sel) return null;
  if (sel.kind === "ledger") return { kind: "ledger", rows: sel.rows.map(ledgerAuxRow) };
  const entryOf = new Map<string, { id: string; voucher: string | null }>();
  for (const e of base.checksInput.entries) entryOf.set(`${e.source}|${e.day}`, { id: e.id, voucher: e.voucher ?? null });
  const rows = sel.rows.map((f) => {
    const day = engineDay(f.origin, f.dateIso, base.tenant.cutoffHour);
    const entry = day ? entryOf.get(`${ORIGIN_SOURCE[f.origin]}|${day}`) : undefined;
    const entryId = entry?.id ?? null;
    const dian = f.docKind === "invoice" && f.docId ? base.checksInput.dianInvoices.get(f.docId) : undefined;
    const flags: AuxFlag[] = [];
    if (f.docKind === "refund") flags.push("estimated");
    if (dian?.state === "rejected") flags.push("dianRejected");
    else if (dian && dian.state !== "accepted") flags.push("dianPending");
    if (day && !entryId) flags.push("noEntry");
    return { ...docAuxRow(f, { entryId, day, flags }), voucher: entry?.voucher ?? null };
  });
  return { kind: "docs", rows };
}
