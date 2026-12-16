import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import es from "../../../messages/es.json";
import en from "../../../messages/en.json";
import pt from "../../../messages/pt.json";
import { renderXlsx } from "@/lib/export/xlsx";
import { renderPdf } from "@/lib/export/pdf";
import { keyT, plainRows, testContext } from "@/test/exportDoc";
import type { Pnl, CategoryLine } from "./accounting";
import type { AssetDto } from "./activosQuery";
import type { BudgetExecutionRow } from "./budgets";
import type { DeferredItemDto } from "./deferredQuery";
import type { Statements } from "./reports";
import { parseChartCsv } from "./chartImport";
import {
  assetsDoc,
  bankDoc,
  budgetDoc,
  chartDoc,
  deferredDoc,
  pnlDoc,
  statementsDoc,
  type ChartExportRow,
} from "./accountingExportDocs";

const CATALOGS = { es, en, pt } as const;

/** Traductor real de un namespace del catálogo (interpolación simple `{x}`). */
function catalogT(locale: keyof typeof CATALOGS, ns: string) {
  const dict = (CATALOGS[locale] as unknown as Record<string, Record<string, string>>)[ns]!;
  return (key: string, values?: Record<string, string | number>) => {
    const raw = dict[key];
    if (raw === undefined) throw new Error(`${locale}.${ns}.${key} no existe`);
    return raw.replace(/\{(\w+)\}/g, (_, k: string) => String(values?.[k] ?? `{${k}}`));
  };
}

const COMMON = { period: "noviembre de 2026", totalLabel: "Total" };

describe("PYG del mes", () => {
  const pnl = {
    salesCents: 10_000_000,
    tipsCents: 800_000,
    taxesCents: 0,
    consumptionCents: 3_500_000,
    wasteCents: 150_000,
    grossProfitCents: 6_350_000,
    grossMarginPct: 63.5,
    labor: { totalCents: 2_000_000 },
    expensesByCategory: [
      { category: "Arriendo", amountCents: 1_500_000, source: "expense" },
      { category: "", amountCents: 300_000, source: "non_inventory_purchases" },
    ],
    expensesCents: 1_800_000,
    operatingProfitCents: 2_550_000,
    operatingMarginPct: 25.5,
    purchasesReceivedCents: 4_000_000,
    primeCostPct: 56.5,
  } as unknown as Pnl;
  const categories: CategoryLine[] = [
    { category: "Platos fuertes", salesCents: 7_000_000, cmvCents: 2_500_000 },
    { category: "Bebidas", salesCents: 3_000_000, cmvCents: 1_000_000 },
  ];

  it("deducciones en negativo, % como fracción y utilidad operativa como total", () => {
    const doc = pnlDoc(pnl, categories, { ...COMMON, t: keyT, month: "2026-11" });
    const rows = plainRows(doc.sections[0]!);
    expect(rows[0]).toEqual(["subtotal", "pnlSales", 10_000_000, 1]);
    expect(rows).toContainEqual(["row", "pnlConsumption", -3_500_000, null]);
    expect(rows).toContainEqual(["subtotal", "pnlGrossProfit", 6_350_000, 0.635]);
    expect(rows).toContainEqual(["row", "laborPnlLine", -2_000_000, null]);
    expect(rows).toContainEqual(["row", "nonInventoryPurchases", -300_000, null]);
    expect(rows).toContainEqual(["total", "pnlOperatingProfit", 2_550_000, 0.255]);
    expect(rows.at(-1)).toEqual(["row", "laborPrimeCost", null, 0.565]);
    expect(doc.fileBase).toBe("pyg-2026-11");
  });

  it("ventas por categoría en el orden recibido, con margen y total que cuadra", () => {
    const doc = pnlDoc(pnl, categories, { ...COMMON, t: keyT, month: "2026-11" });
    const cat = plainRows(doc.sections[1]!);
    expect(cat.map((r) => r[1])).toEqual(["Platos fuertes", "Bebidas", "catTotal"]);
    expect(cat[0]).toEqual(["row", "Platos fuertes", 7_000_000, 2_500_000, 4_500_000, 4_500_000 / 7_000_000]);
    expect(cat.at(-1)).toEqual(["total", "catTotal", 10_000_000, 3_500_000, 6_500_000, 0.65]);
  });

  it("sin CMV la sección de categorías sólo lleva ventas", () => {
    const doc = pnlDoc(pnl, [{ category: "Todo", salesCents: 5, cmvCents: 0 }], { ...COMMON, t: keyT, month: "2026-11" });
    expect(doc.sections[1]!.columns).toHaveLength(2);
  });
});

describe("estados del mes (pestaña Estados)", () => {
  const st: Statements = {
    trial: {
      rows: [
        { code: "110505", name: "Caja general", debitCents: 5_000_000, creditCents: 0, balanceCents: 5_000_000 },
        { code: "413505", name: "Ventas", debitCents: 0, creditCents: 5_000_000, balanceCents: -5_000_000 },
      ],
      totalDebitCents: 5_000_000,
      totalCreditCents: 5_000_000,
      balanced: true,
    },
    income: {
      ingresosCents: 5_000_000,
      costosCents: 2_000_000,
      gastosCents: 1_000_000,
      utilidadBrutaCents: 3_000_000,
      utilidadOperacionalCents: 2_000_000,
      ingresos: [{ code: "4135", name: "Comercio", amountCents: 5_000_000 }],
      costos: [{ code: "6135", name: "Costo de ventas", amountCents: 2_000_000 }],
      gastos: [{ code: "5105", name: "Personal", amountCents: 1_000_000 }],
    },
    balance: {
      activoCents: 5_000_000,
      pasivoCents: 3_000_000,
      patrimonioCents: 0,
      resultadoCents: 2_000_000,
      patrimonioTotalCents: 2_000_000,
      balanced: true,
      activo: [{ code: "1105", name: "Caja", amountCents: 5_000_000 }],
      pasivo: [{ code: "2205", name: "Proveedores", amountCents: 3_000_000 }],
      patrimonio: [],
    },
  };

  it("las mismas cifras de la pantalla: costos y gastos en negativo, totales y cuadre", () => {
    const doc = statementsDoc(st, { ...COMMON, t: keyT, month: "2026-11" });
    expect(doc.sections.map((s) => s.title)).toEqual(["stIncome", "stBalance", "stTrial"]);
    const inc = plainRows(doc.sections[0]!);
    expect(inc).toContainEqual(["row", "6135", "Costo de ventas", -2_000_000]);
    expect(inc).toContainEqual(["subtotal", "", "stCostos", -2_000_000]);
    expect(inc.at(-1)).toEqual(["total", "", "stUtilidadOper", 2_000_000]);
    const bal = plainRows(doc.sections[1]!);
    expect(bal.at(-1)).toEqual(["total", "", "stPasivoPatrimonio", 5_000_000]);
    expect(doc.sections[1]!.note).toBe("stBalancedOk");
    const trial = plainRows(doc.sections[2]!);
    expect(trial[0]).toEqual(["row", "110505", "Caja general", 5_000_000, null]);
    expect(trial.at(-1)).toEqual(["total", "", "stTotales", 5_000_000, 5_000_000]);
    expect(doc.fileBase).toBe("estados-2026-11");
  });
});

describe("activos, diferidos, presupuesto y bancos", () => {
  it("activos: fecha de compra como fecha, valores en centavos y totales", () => {
    const assets = [
      { id: "a", code: "AF-01", name: "Horno", purchaseDate: "2026-01-15", purchaseCents: 12_000_000, depreciatedCents: 1_000_000, bookValueCents: 11_000_000, postedMonths: 10, usefulLifeMonths: 120, active: true },
      { id: "b", code: null, name: "Nevera", purchaseDate: "2025-06-01", purchaseCents: 3_000_000, depreciatedCents: 3_000_000, bookValueCents: 0, postedMonths: 60, usefulLifeMonths: 60, active: false },
    ] as unknown as AssetDto[];
    const doc = assetsDoc(assets, { ...COMMON, t: keyT });
    const rows = plainRows(doc.sections[0]!);
    expect(doc.sections[0]!.columns.map((c) => c.kind)).toEqual(["text", "text", "date", "money", "money", "money", "text", "text"]);
    expect(rows[0]).toEqual(["row", "AF-01", "Horno", "2026-01-15", 12_000_000, 1_000_000, 11_000_000, "assetLifeProgress(10,120)", "assetStatusActive"]);
    expect(rows[1]![8]).toBe("assetStatusDisposed");
    expect(rows.at(-1)).toEqual(["total", "", "Total", null, 15_000_000, 4_000_000, 11_000_000, "", ""]);
  });

  it("diferidos: tipo y estado traducidos, saldo y total", () => {
    const items = [
      { id: "d", name: "Seguro anual", kind: "expense", startDate: "2026-02-01", totalCents: 2_400_000, amortizedCents: 2_000_000, balanceCents: 400_000, postedMonths: 10, months: 12, status: "active" },
    ] as unknown as DeferredItemDto[];
    const rows = plainRows(deferredDoc(items, { ...COMMON, t: keyT }).sections[0]!);
    expect(rows[0]).toEqual(["row", "Seguro anual", "kindExpense", "2026-02-01", 2_400_000, 2_000_000, 400_000, "monthsOf(10,12)", "statusActive"]);
    expect(rows.at(-1)).toEqual(["total", "Total", "", null, 2_400_000, 2_000_000, 400_000, "", ""]);
  });

  it("presupuesto: % de ejecución como fracción, anual marcado y total con su %", () => {
    const rows: BudgetExecutionRow[] = [
      { id: "1", accountCode: "5135", accountName: "Servicios", costCenterId: null, costCenterName: null, month: 11, budgetCents: 1_000_000, actualCents: 1_100_000, varianceCents: -100_000, pct: 110, status: "over" },
      { id: "2", accountCode: "5120", accountName: "Arriendo", costCenterId: "c", costCenterName: "Salón", month: null, budgetCents: 3_000_000, actualCents: 3_000_000, varianceCents: 0, pct: 100, status: "warn" },
    ];
    const doc = budgetDoc(rows, { ...COMMON, t: keyT, month: "2026-11" });
    const out = plainRows(doc.sections[0]!);
    expect(out[0]).toEqual(["row", "5135", "Servicios", "budgetCenterGeneral", 1_000_000, 1_100_000, -100_000, 1.1, "budgetStatus_over"]);
    expect(out[1]![2]).toBe("Arriendo (budgetAnnualBadge)");
    expect(out.at(-1)).toEqual(["total", "", "Total", "", 4_000_000, 4_100_000, -100_000, 4_100_000 / 4_000_000, ""]);
    expect(doc.fileBase).toBe("presupuesto-2026-11");
  });

  it("bancos: fecha civil del movimiento, importe con signo y total", () => {
    const doc = bankDoc(
      [
        { id: "x", date: "2026-11-03T00:00:00.000Z", description: "4x1000", amountCents: -12_000 },
        { id: "y", date: "2026-11-05T00:00:00.000Z", description: "Intereses", amountCents: 3_000 },
      ],
      { ...COMMON, t: keyT },
    );
    expect(plainRows(doc.sections[0]!)).toEqual([
      ["row", "2026-11-03", "4x1000", -12_000],
      ["row", "2026-11-05", "Intereses", 3_000],
      ["total", null, "Total", -9_000],
    ]);
  });
});

describe("plan de cuentas: el Excel exportado se vuelve a importar", () => {
  const plan: ChartExportRow[] = [
    { code: "1", name: "Activo", type: "activo", nature: "debito", postable: false, active: true, level: 1 },
    { code: "11", name: "Disponible", type: "activo", nature: "debito", postable: false, active: true, level: 2 },
    { code: "1105", name: "Caja", type: "activo", nature: "debito", postable: false, active: true, level: 3 },
    { code: "110505", name: "Caja general", type: "activo", nature: "debito", postable: true, active: true, level: 4 },
    { code: "1592", name: "Depreciación acumulada; equipo", type: "activo", nature: "credito", postable: false, active: true, level: 3 },
    { code: "159205", name: 'Cuenta "especial", con coma', type: "activo", nature: "credito", postable: true, active: false, level: 4 },
  ];

  for (const locale of ["es", "en", "pt"] as const) {
    it(`${locale}: copiar las celdas del Excel y pegarlas en «Importar» devuelve el mismo plan`, async () => {
      const t = catalogT(locale, "opErp");
      const tx = catalogT(locale, "accountingExport");
      const doc = chartDoc(plan, { t, yes: tx("yes"), no: tx("no"), typeLabel: (k) => k });
      const buf = await renderXlsx(doc, testContext());
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(buf as unknown as ArrayBuffer);
      const ws = wb.worksheets[0]!;
      // Desde la fila de encabezados (después del bloque del comercio).
      const lines: string[] = [];
      let started = false;
      ws.eachRow((row) => {
        const cells = (row.values as unknown[]).slice(1).map((v) => (v == null ? "" : String(v)));
        if (!started && cells[0] === t("chartCodeLabel")) started = true;
        // Como copia Excel (o Sheets) al portapapeles: TSV, y entre comillas
        // las celdas que traen comillas, tabulador o salto de línea.
        const copy = (c: string) => (/["\t\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c);
        if (started) lines.push(cells.map(copy).join("\t"));
      });
      const { rows, issues } = parseChartCsv(lines.join("\n"));
      expect(issues).toEqual([]);
      const back = new Map(rows.map((r) => [r.code, r]));
      for (const a of plan) {
        expect(back.get(a.code), a.code).toMatchObject({ name: a.name, nature: a.nature, postable: a.postable, synthesized: false });
      }
    });
  }
});

describe("renderizado con textos reales", () => {
  it("el PDF y el Excel de los estados se generan en los tres idiomas", async () => {
    for (const locale of ["es", "en", "pt"] as const) {
      const doc = statementsDoc(
        {
          trial: { rows: [], totalDebitCents: 0, totalCreditCents: 0, balanced: true },
          income: { ingresosCents: 0, costosCents: 0, gastosCents: 0, utilidadBrutaCents: 0, utilidadOperacionalCents: 0, ingresos: [], costos: [], gastos: [] },
          balance: { activoCents: 0, pasivoCents: 0, patrimonioCents: 0, resultadoCents: 0, patrimonioTotalCents: 0, balanced: true, activo: [], pasivo: [], patrimonio: [] },
        },
        { ...COMMON, t: catalogT(locale, "opErp"), month: "2026-11" },
      );
      const pdf = await renderPdf(doc, testContext());
      expect(Buffer.from(pdf).subarray(0, 5).toString()).toBe("%PDF-");
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load((await renderXlsx(doc, testContext())) as unknown as ArrayBuffer);
      expect(wb.worksheets).toHaveLength(3);
    }
  });
});
