// Exportaciones Excel/PDF de las pestañas de Contabilidad: el gate corta
// antes de consultar (sin sesión, sin módulo), cada consulta va con el
// comercio de la SESIÓN (nunca uno de la URL), el CSV retirado responde 410
// y cada ruta entrega su archivo con el orden de la pantalla. Textos con el
// catálogo REAL (`messages/es.json`): una clave que no exista falla aquí.
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const state = {
    ctx: { restaurantId: "r1", country: "CO", userId: "u1" } as
      | { restaurantId: string; country: string; userId: string }
      | { error: string; status: number },
    calls: [] as { fn: string; restaurantId: unknown }[],
    /** true → cada consulta devuelve su conjunto vacío (reporte sin datos). */
    empty: false,
  };
  const track = <T>(fn: string, value: T, emptyValue: T) =>
    vi.fn(async (arg: unknown) => {
      const restaurantId = typeof arg === "object" && arg !== null && "where" in arg ? (arg as { where: { restaurantId: unknown } }).where.restaurantId : arg;
      state.calls.push({ fn, restaurantId });
      return state.empty ? emptyValue : value;
    });
  return {
    state,
    listAssets: track("listAssets", [
      { id: "a", code: "AF-01", name: "Horno", purchaseDate: "2026-01-15", purchaseCents: 12_000_000, depreciatedCents: 1_000_000, bookValueCents: 11_000_000, postedMonths: 10, usefulLifeMonths: 120, active: true },
      { id: "b", code: "AF-02", name: "Batidora", purchaseDate: "2026-03-01", purchaseCents: 900_000, depreciatedCents: 100_000, bookValueCents: 800_000, postedMonths: 8, usefulLifeMonths: 60, active: true },
    ], []),
    listDeferredItems: track("listDeferredItems", [
      { id: "d1", name: "Seguro", kind: "expense", startDate: "2026-02-01", totalCents: 2_400_000, amortizedCents: 2_000_000, balanceCents: 400_000, postedMonths: 10, months: 12, status: "active" },
      { id: "d2", name: "Anticipo evento", kind: "income", startDate: "2026-06-01", totalCents: 1_000_000, amortizedCents: 0, balanceCents: 1_000_000, postedMonths: 0, months: 6, status: "active" },
    ], []),
    loadBudgetExecution: vi.fn(async (restaurantId: string, year: number, month: number) => {
      state.calls.push({ fn: "loadBudgetExecution", restaurantId });
      if (state.empty) return { year, month, rows: [], budgets: [] };
      return {
        year,
        month,
        rows: [
          { id: "1", accountCode: "5135", accountName: "Servicios", costCenterId: null, costCenterName: null, month, budgetCents: 1_000_000, actualCents: 1_100_000, varianceCents: -100_000, pct: 110, status: "over" },
          { id: "2", accountCode: "5120", accountName: "Arriendo", costCenterId: null, costCenterName: null, month, budgetCents: 3_000_000, actualCents: 2_000_000, varianceCents: 1_000_000, pct: 66.7, status: "ok" },
        ],
        budgets: [],
      };
    }),
    loadStatements: vi.fn(async (restaurantId: string) => {
      state.calls.push({ fn: "loadStatements", restaurantId });
      if (state.empty) {
        return {
          trial: { rows: [], totalDebitCents: 0, totalCreditCents: 0, balanced: true },
          income: { ingresosCents: 0, costosCents: 0, gastosCents: 0, utilidadBrutaCents: 0, utilidadOperacionalCents: 0, ingresos: [], costos: [], gastos: [] },
          balance: { activoCents: 0, pasivoCents: 0, patrimonioCents: 0, resultadoCents: 0, patrimonioTotalCents: 0, balanced: true, activo: [], pasivo: [], patrimonio: [] },
        };
      }
      return {
        trial: { rows: [{ code: "110505", name: "Caja", debitCents: 100, creditCents: 0, balanceCents: 100 }], totalDebitCents: 100, totalCreditCents: 100, balanced: true },
        income: { ingresosCents: 100, costosCents: 0, gastosCents: 0, utilidadBrutaCents: 100, utilidadOperacionalCents: 100, ingresos: [], costos: [], gastos: [] },
        balance: { activoCents: 100, pasivoCents: 0, patrimonioCents: 0, resultadoCents: 100, patrimonioTotalCents: 100, balanced: true, activo: [], pasivo: [], patrimonio: [] },
      };
    }),
    loadChartOfAccounts: track("loadChartOfAccounts", [
      { code: "1", name: "Activo", type: "activo", nature: "debito", postable: false, active: true, level: 1, parentCode: null },
      { code: "11", name: "Disponible", type: "activo", nature: "debito", postable: false, active: true, level: 2, parentCode: "1" },
      { code: "1105", name: "Caja", type: "activo", nature: "debito", postable: true, active: true, level: 3, parentCode: "11" },
      { code: "1110", name: "Bancos", type: "activo", nature: "debito", postable: true, active: true, level: 3, parentCode: "11" },
    ], []),
    bankFindMany: track("bankStatementLine.findMany", [
      { id: "x", date: new Date("2026-11-03T00:00:00Z"), description: "4x1000", amountCents: -12_000 },
      { id: "y", date: new Date("2026-11-05T00:00:00Z"), description: "Intereses", amountCents: 3_000 },
    ], []),
  };
});

vi.mock("@/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("@/lib/erp/access", () => ({
  getErpContext: vi.fn(async () => h.state.ctx),
  isDenied: (ctx: unknown) => typeof ctx === "object" && ctx !== null && "error" in ctx,
}));
vi.mock("next-intl/server", async () => (await import("@/test/strictIntl")).strictIntlServer());
vi.mock("@/lib/erp/activosQuery", () => ({ listAssets: h.listAssets }));
vi.mock("@/lib/erp/deferredQuery", () => ({ listDeferredItems: h.listDeferredItems }));
vi.mock("@/lib/erp/budgets", () => ({ loadBudgetExecution: h.loadBudgetExecution }));
vi.mock("@/lib/erp/reports", () => ({ loadStatements: h.loadStatements }));
vi.mock("@/lib/erp/ledger", () => ({ loadChartOfAccounts: h.loadChartOfAccounts }));
vi.mock("@/lib/db", () => ({
  db: {
    restaurant: { findUnique: async () => exportTenant },
    bankStatementLine: { findMany: h.bankFindMany },
  },
}));
vi.mock("@/lib/billing/countries", () => ({ getCurrencyForCountry: async () => "COP" }));

import { GET as assetsGet } from "./activos/export/route";
import { GET as deferredGet } from "./deferred/export/route";
import { GET as budgetGet } from "./presupuesto/export/route";
import { GET as bankGet } from "./bank/export/route";
import { GET as statementsGet } from "./statements/export/route";
import { GET as chartGet } from "./chart/export/route";
import { dataRows, exportTenant, headerRow, pdfText, xlsxSheets } from "@/test/exportResponse";
import { keyLikeStrings } from "@/test/strictIntl";
import es from "../../../../../messages/es.json";

const X = es.accountingExport;

type Handler = (req: Request) => Promise<Response>;
const ROUTES: { name: string; handler: Handler; path: string; base: string }[] = [
  { name: "activos", handler: assetsGet as unknown as Handler, path: "activos/export", base: "" },
  { name: "diferidos", handler: deferredGet as unknown as Handler, path: "deferred/export", base: "" },
  { name: "presupuesto", handler: budgetGet as unknown as Handler, path: "presupuesto/export", base: "month=2026-11" },
  { name: "bancos", handler: bankGet as unknown as Handler, path: "bank/export", base: "" },
  { name: "estados", handler: statementsGet as unknown as Handler, path: "statements/export", base: "month=2026-11" },
  { name: "plan de cuentas", handler: chartGet as unknown as Handler, path: "chart/export", base: "" },
];

function call(route: (typeof ROUTES)[number], extra: string): Promise<Response> {
  const qs = [route.base, extra].filter(Boolean).join("&");
  return route.handler(new Request(`http://localhost/api/operator/accounting/${route.path}${qs ? `?${qs}` : ""}`));
}

beforeEach(() => {
  h.state.ctx = { restaurantId: "r1", country: "CO", userId: "u1" };
  h.state.calls = [];
  h.state.empty = false;
});

describe.each(ROUTES)("exportación de $name", (route) => {
  it("sin sesión (401) o sin el módulo (403): corta antes de consultar", async () => {
    h.state.ctx = { error: "unauthorized", status: 401 };
    expect((await call(route, "format=xlsx")).status).toBe(401);
    h.state.ctx = { error: "module_disabled", status: 403 };
    expect((await call(route, "format=pdf")).status).toBe(403);
    expect(h.state.calls).toEqual([]);
  });

  it("CSV retirado o sin formato → 410 explícito con los formatos vigentes", async () => {
    for (const extra of ["format=csv", ""]) {
      const res = await call(route, extra);
      expect(res.status).toBe(410);
      expect(await res.json()).toEqual({ error: "csv_removed", formats: ["xlsx", "pdf"] });
    }
  });

  it("consulta SOLO el comercio de la sesión, aunque la URL traiga otro", async () => {
    const res = await call(route, "format=xlsx&restaurantId=otro&restaurant=otro");
    expect(res.status).toBe(200);
    expect(h.state.calls.length).toBeGreaterThan(0);
    expect(h.state.calls.every((c) => c.restaurantId === "r1")).toBe(true);
  });

  it("ningún texto con pinta de clave sin traducir en el Excel ni en el PDF", async () => {
    const sheets = await xlsxSheets(await call(route, "format=xlsx&sort=name&dir=desc&q=caja"));
    const xlsxText = sheets.flatMap((s) => [s.name, ...s.rows.flat().map((v) => (v == null ? "" : String(v)))]).join(" ");
    expect(keyLikeStrings(xlsxText)).toEqual([]);
    const { text } = await pdfText(await call(route, "format=pdf"));
    expect(keyLikeStrings(text)).toEqual([]);
  });

  it("sin datos: un Excel válido (≥ 1 hoja) con encabezados y «sin datos», y un PDF que lo dice", async () => {
    h.state.empty = true;
    const sheets = await xlsxSheets(await call(route, "format=xlsx"));
    expect(sheets.length).toBeGreaterThan(0);
    for (const sheet of sheets) {
      expect(headerRow(sheet).filter(Boolean).length).toBeGreaterThan(0);
      expect(dataRows(sheet).flat()).toContain(X.noRows);
    }
    const { text } = await pdfText(await call(route, "format=pdf"));
    expect(text).toContain(X.noRows);
  });

  it("Excel y PDF con nombre saneado, sin caché y con el comercio en la cabecera", async () => {
    const xlsx = await call(route, "format=xlsx");
    expect(xlsx.headers.get("content-type")).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(xlsx.headers.get("cache-control")).toBe("no-store");
    expect(xlsx.headers.get("content-disposition")).toMatch(/^attachment; filename="[a-z0-9-]+-casa-teresita\.xlsx"$/);
    const pdf = await call(route, "format=pdf");
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    const { text } = await pdfText(pdf);
    expect(text).toContain("CASA TERESITA");
    expect(text).toContain("900.373.076-4");
  });
});

describe("contenido y orden", () => {
  it("activos: el orden de la tabla (`sort`/`dir`) y el filtro visible en la cabecera", async () => {
    const res = await call(ROUTES[0]!, "format=xlsx&sort=book&dir=asc");
    const [sheet] = await xlsxSheets(res);
    const rows = dataRows(sheet!);
    expect(rows.map((r) => r[1]).slice(0, 2)).toEqual(["Batidora", "Horno"]);
    expect(rows[0]![5]).toBe(8_000);
    expect(sheet!.rows.flat().join(" ")).toContain(es.opErp.tableSortMobileLabel);
  });

  it("diferidos: tipo traducido y orden por su etiqueta", async () => {
    const res = await call(ROUTES[1]!, "format=xlsx&sort=balance&dir=desc");
    const rows = dataRows((await xlsxSheets(res))[0]!);
    expect(rows.map((r) => r[0]).slice(0, 2)).toEqual(["Anticipo evento", "Seguro"]);
    expect(rows[0]![1]).toBe(es.opDiferidos.kindIncome);
  });

  it("presupuesto: mes inválido → 400; el mes llega a la consulta", async () => {
    expect((await budgetGet(new Request("http://localhost/x?format=xlsx&month=2026-13"))).status).toBe(400);
    expect((await budgetGet(new Request("http://localhost/x?format=xlsx"))).status).toBe(400);
    const res = await call(ROUTES[2]!, "format=xlsx&sort=pct&dir=desc");
    expect(h.loadBudgetExecution).toHaveBeenLastCalledWith("r1", 2026, 11);
    const rows = dataRows((await xlsxSheets(res))[0]!);
    expect(rows[0]![0]).toBe("5135");
    expect(rows[0]![6]).toBeCloseTo(1.1);
  });

  it("bancos: sólo pendientes del comercio, fecha como fecha e importe con signo", async () => {
    const res = await call(ROUTES[3]!, "format=xlsx&sort=amount&dir=asc");
    expect(h.bankFindMany.mock.calls[0]![0]).toMatchObject({ where: { restaurantId: "r1", status: "pending" } });
    const [sheet] = await xlsxSheets(res);
    expect(headerRow(sheet!)).toEqual([es.opErp.bankColDate, es.opErp.bankColDescription, es.opErp.bankColAmount]);
    const rows = dataRows(sheet!);
    expect(rows[0]![0]).toBeInstanceOf(Date);
    expect(rows.map((r) => r[2])).toEqual([-120, 30, -90]);
  });

  it("estados: mes inválido → 400; una hoja por estado", async () => {
    expect((await statementsGet(new Request("http://localhost/x?format=pdf&month=nov"))).status).toBe(400);
    const sheets = await xlsxSheets(await call(ROUTES[4]!, "format=xlsx"));
    expect(sheets.map((s) => s.name)).toEqual([es.opErp.stIncome, es.opErp.stBalance, es.opErp.stTrial].map((n) => n.slice(0, 31)));
  });

  it("plan de cuentas: la búsqueda conserva las madres", async () => {
    const res = await call(ROUTES[5]!, "format=xlsx&q=bancos");
    const codes = dataRows((await xlsxSheets(res))[0]!).map((r) => r[0]);
    expect(codes).toEqual(["1", "11", "1110"]);
  });
});
