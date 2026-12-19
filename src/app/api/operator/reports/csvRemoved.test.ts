// Enlaces viejos al CSV de los reportes contables: 410 `csv_removed` con los
// formatos vigentes ANTES de tocar la base (un bot o un marcador guardado no
// debe disparar las consultas del período). Cada consulta está mockeada para
// fallar si alguien la llama.
import { describe, expect, it, vi } from "vitest";

const { calls, spy } = vi.hoisted(() => {
  const calls: string[] = [];
  const spy = (name: string) =>
    vi.fn(async () => {
      calls.push(name);
      throw new Error(`${name} no debía consultarse`);
    });
  return { calls, spy };
});

vi.mock("@/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("@/lib/erp/access", () => ({
  getErpContext: async () => ({ restaurantId: "r1", country: "CO", userId: "u1" }),
  isDenied: () => false,
}));
vi.mock("next-intl/server", async () => (await import("@/test/strictIntl")).strictIntlServer());
vi.mock("@/lib/db", () => ({
  db: new Proxy({}, { get: (_, model) => new Proxy({}, { get: (__, op) => spy(`db.${String(model)}.${String(op)}`) }) }),
}));
vi.mock("@/lib/erp/reports/queries", () => ({
  loadReportAccounts: spy("loadReportAccounts"),
  loadTrialBalanceRows: spy("loadTrialBalanceRows"),
  loadLedgerLines: spy("loadLedgerLines"),
  loadEntriesWithLines: spy("loadEntriesWithLines"),
  loadBalancesThrough: spy("loadBalancesThrough"),
  loadResultMovements: spy("loadResultMovements"),
  loadClosingDates: spy("loadClosingDates"),
  loadEntryYears: spy("loadEntryYears"),
  loadReportBusiness: spy("loadReportBusiness"),
}));
vi.mock("@/lib/erp/reports/carteraQueries", () => ({
  loadPayablesDocs: spy("loadPayablesDocs"),
  loadReceivableDocs: spy("loadReceivableDocs"),
}));
vi.mock("@/lib/erp/reports/taxesReport", () => ({ loadTaxesDetailReport: spy("loadTaxesDetailReport") }));
vi.mock("@/lib/erp/reports/taxesDrillReport", () => ({
  loadTaxesDrillBase: spy("loadTaxesDrillBase"),
  auxRowsForNode: spy("auxRowsForNode"),
  taxChecks: spy("taxChecks"),
}));

import { GET as balanceSheet } from "./balance-sheet/route";
import { GET as cartera } from "./cartera/route";
import { GET as dailyBook } from "./daily-book/route";
import { GET as generalLedger } from "./general-ledger/route";
import { GET as incomeStatement } from "./income-statement/route";
import { GET as taxesAux } from "./taxes-aux/route";
import { GET as taxesDetail } from "./taxes-detail/route";
import { GET as trialBalance } from "./trial-balance/route";

type Handler = (req: Request) => Promise<Response>;
const ROUTES: [string, Handler][] = [
  ["balance-sheet", balanceSheet as unknown as Handler],
  ["cartera", cartera as unknown as Handler],
  ["daily-book", dailyBook as unknown as Handler],
  ["general-ledger", generalLedger as unknown as Handler],
  ["income-statement", incomeStatement as unknown as Handler],
  ["taxes-aux", taxesAux as unknown as Handler],
  ["taxes-detail", taxesDetail as unknown as Handler],
  ["trial-balance", trialBalance as unknown as Handler],
];

describe.each(ROUTES)("GET /api/operator/reports/%s?format=csv", (name, handler) => {
  it("410 con los formatos vigentes y sin una sola consulta", async () => {
    calls.length = 0;
    const extra = name === "taxes-aux" ? "&nodo=todo" : "";
    const res = await handler(new Request(`http://localhost/api/operator/reports/${name}?desde=2026-11-01&hasta=2026-11-30${extra}&format=csv`));
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ error: "csv_removed", formats: ["xlsx", "pdf"] });
    expect(calls).toEqual([]);
  });
});
