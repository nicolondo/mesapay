import { resolvePostableCode } from "../chart";
import type { ReportPeriod } from "./period";
import { buildPracticedReport, isPracticed, type RetentionDocuments } from "./practicedRetentions";
import type { LedgerFact } from "./taxesDrill";
import { taxPeriodRanges } from "./taxesPeriod";
import { loadExpenseTaxDocs, loadPurchaseTaxDocs } from "./taxesQueries";

/** Una reversa en el primer mes abierto puede deshacer un asiento de un
 * mes cerrado. Consultar sólo los días originales, en lote, sin incluir sus
 * documentos en los totales documentales del período actual. */
export async function practicedReport(
  restaurantId: string, period: ReportPeriod, docs: RetentionDocuments, ledger: readonly LedgerFact[], cutoff: number,
  accounts: readonly { code: string; active: boolean; postable: boolean }[],
) {
  const expenses = new Set<string>();
  const purchases = new Set<string>();
  for (const { family, reversal } of ledger) {
    if (!isPracticed(family) || !reversal?.day) continue;
    const { day, source } = reversal;
    if (day >= period.desde && day <= period.hasta) continue;
    if (source === "expense") expenses.add(day);
    if (source === "purchase") purchases.add(day);
  }
  const ranges = (day: string) => taxPeriodRanges({ desde: day, hasta: day }, cutoff);
  const [pastExpenses, pastPurchases] = await Promise.all([
    expenses.size ? loadExpenseTaxDocs(restaurantId, [...expenses].map((d) => ranges(d).calendar)) : [],
    purchases.size ? loadPurchaseTaxDocs(restaurantId, [...purchases].map((d) => ranges(d).business)) : [],
  ]);
  // El motor resuelve una cuenta madre a la auxiliar imputable del plan.
  const index = new Map(accounts.map((account) => [account.code, account]));
  return buildPracticedReport(docs, ledger, cutoff, { purchases: pastPurchases, expenses: pastExpenses },
    (code) => resolvePostableCode(index, code) ?? code);
}
