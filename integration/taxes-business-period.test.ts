// «Impuestos del período» usa el MISMO día y mes que el motor contable, contra
// PostgreSQL real. Comercio con hora de corte 5 (día de negocio de 05:00 a
// 05:00 en Bogotá, como los 15 comercios de producción) y documentos en los
// bordes de noviembre de 2026 (ver `taxes-period-fixture.ts`): ventas a las
// 23:30 del último día, 00:30, 04:59 y 05:00 del día 1, al inicio y al final
// del mes; compras en los bordes; un gasto del último día; una nota crédito
// de proveedor anulada la madrugada del 1-dic y un reembolso de esa misma
// madrugada. Para octubre, noviembre y diciembre comprueba que:
//
//  1. los documentos de Impuestos son los del día de negocio (no los del mes UTC);
//  2. Impuestos cuadra al peso con lo que el motor asentó ese mes en las
//     cuentas de impuestos (INC, IVA, retefuente): cruce y conciliación en cero;
//  3. cuadra con el Libro de ventas y el Libro de compras del mes.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "../src/lib/db";
import { accountingMonthRange, loadPurchasesBook, loadSalesBook } from "../src/lib/erp/accountingData";
import { monthRange } from "../src/lib/erp/accounting";
import { loadTaxesDetailReport, loadTaxesReport } from "../src/lib/erp/reports/taxesReport";
import { clearTaxesDrillCache, loadTaxesDrillBase, loadTaxesTrend, taxChecks } from "../src/lib/erp/reports/taxesDrillReport";
import { taxPeriodRanges } from "../src/lib/erp/reports/taxesPeriod";
import { loadSaleTaxDocs } from "../src/lib/erp/reports/taxesQueries";
import { tileValue } from "../src/lib/erp/reports/taxesTrend";
import { PURCHASES, SALES, deleteBordersTenant, seedBordersTenant, type BordersFixture } from "./taxes-period-fixture";

vi.mock("../src/lib/events", () => ({ publishOrderEvent: vi.fn() }));
const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(database.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(database.pathname)) {
  throw new Error("Isolated local database required");
}

const PERIODS = {
  "2026-10": { desde: "2026-10-01", hasta: "2026-10-31" },
  "2026-11": { desde: "2026-11-01", hasta: "2026-11-30" },
  "2026-12": { desde: "2026-12-01", hasta: "2026-12-31" },
} as const;
type Month = keyof typeof PERIODS;
const MONTHS = Object.keys(PERIODS) as Month[];

let f: BordersFixture;

/** Movimiento neto del libro en el mes (UTC: los asientos diarios van a las 05:00Z de su día de negocio). */
async function ledgerNet(restaurantId: string, month: Month, prefix: string, side: "credit" | "debit") {
  const range = monthRange(month)!;
  const lines = await db.journalLine.findMany({
    where: { accountCode: { startsWith: prefix }, entry: { restaurantId, date: { gte: range.from, lt: range.to } } },
    select: { debitCents: true, creditCents: true },
  });
  const net = lines.reduce((s, l) => s + Number(l.creditCents) - Number(l.debitCents), 0);
  return side === "credit" ? net : -net;
}

beforeAll(async () => {
  clearTaxesDrillCache();
  f = await seedBordersTenant();
}, 120_000);

afterAll(async () => {
  if (f) await deleteBordersTenant(f.restaurantId);
  await db.$disconnect();
});

describe("Impuestos del período = día y mes de negocio del motor (corte 5)", () => {
  it("el fixture SÍ ejercita el borde: con el mes UTC (regla vieja) las ventas caían en otro mes", async () => {
    const nov = taxPeriodRanges(PERIODS["2026-11"], 5);
    const old = await loadSaleTaxDocs(f.restaurantId, nov.calendar.from, nov.calendar.to);
    expect(old.map((s) => s.invoiceId).sort()).toEqual(
      SALES.filter((s) => s.utcMonth === "2026-11").map((s) => f.invoiceIdBySale.get(s.label)).sort(),
    );
    expect(SALES.filter((s) => s.utcMonth !== s.month).length).toBeGreaterThanOrEqual(6);
  });

  for (const month of MONTHS) {
    describe(month, () => {
      const period = PERIODS[month];

      it("ventas y compras del período = las de su día de negocio", async () => {
        const report = await loadTaxesDetailReport(f.restaurantId, period);
        const expectedSales = SALES.filter((s) => s.month === month);
        expect(report.sales.map((r) => r.dateIso).sort()).toEqual(expectedSales.map((s) => s.at.toISOString()).sort());
        const expectedPurchases = PURCHASES.filter((p) => p.month === month);
        expect([...new Set(report.purchases.map((r) => r.dateIso))].sort()).toEqual(
          expectedPurchases.map((p) => p.at.toISOString()).sort(),
        );
      });

      it("cuadra con el libro: INC, IVA y retenciones del motor en las cuentas de impuestos del mes", async () => {
        const report = await loadTaxesReport(f.restaurantId, period);
        // Cruce documentos vs libro por familia, al peso.
        for (const row of report.cross) expect(row, row.key).toMatchObject({ differenceCents: 0 });
        expect(report.cross.length).toBeGreaterThan(0);
        // Y explícito contra las cuentas: INC generado (2412) y retefuente (2365).
        expect(report.documental.totals.incGeneradoCents).toBe(await ledgerNet(f.restaurantId, month, "2412", "credit"));
        expect(report.documental.totals.retefuenteCents).toBe(await ledgerNet(f.restaurantId, month, "2365", "credit"));
        // IVA (2408): generado − descontable de compras y gastos (neto de notas de proveedor).
        const t = report.documental.totals;
        expect(t.ivaGeneradoCents - t.ivaDescontableCents - t.ivaGastosDescontableCents).toBe(
          await ledgerNet(f.restaurantId, month, "2408", "credit"),
        );
      });

      it("el despliegue concilia en cero, sin documentos «sin asiento» ni de «otro día de negocio»", async () => {
        clearTaxesDrillCache();
        const base = await loadTaxesDrillBase(f.restaurantId, period);
        for (const r of base.recon.byTax) {
          expect(r.diffCents, r.tax).toBe(0);
          expect(r.components.corte, r.tax).toBe(0);
          expect(r.components.sinAsiento, r.tax).toBe(0);
        }
        const checks = taxChecks(base);
        expect(checks.find((c) => c.key === "corte")?.count).toBe(0);
        // Cada factura del período lleva el asiento de su día de negocio.
        expect(base.recon.rows.sinAsiento).toEqual([]);
      });

      it("cuadra con el Libro de ventas y el Libro de compras del mes", async () => {
        const range = (await accountingMonthRange(f.restaurantId, month))!;
        const [detail, salesBook, purchasesBook, report] = await Promise.all([
          loadTaxesDetailReport(f.restaurantId, period),
          loadSalesBook(f.restaurantId, range),
          loadPurchasesBook(f.restaurantId, range),
          loadTaxesReport(f.restaurantId, period),
        ]);
        // Mismas facturas, mismo bruto.
        const invoiced = salesBook.orders.filter((o) => o.simpleInvoice);
        expect(invoiced.length).toBe(detail.sales.length);
        expect(invoiced.reduce((s, o) => s + o.totalCents, 0)).toBe(
          detail.sales.reduce((s, r) => s + r.baseCents + r.valorCents, 0),
        );
        // Mismas compras, mismo IVA y retefuente.
        expect(purchasesBook.rows.map((r) => r.id).sort()).toEqual(
          PURCHASES.filter((p) => p.month === month).map((p) => f.purchaseIdByLabel.get(p.label)).sort(),
        );
        const docsPurchaseIva = report.documental.purchases.reduce((s, b) => s + b.taxCents, 0);
        expect(purchasesBook.totals.ivaCents).toBe(docsPurchaseIva + (report.documental.totals.supplierCreditNoteIvaCents ?? 0));
        expect(purchasesBook.totals.retefuenteCents).toBe(
          report.documental.totals.retefuenteCents - report.documental.totals.retencionesGastosCents,
        );
      });
    });
  }

  it("noviembre: las cifras concretas (INC neto de la devolución, compras y la anulación de la madrugada del 1-dic)", async () => {
    const report = await loadTaxesReport(f.restaurantId, PERIODS["2026-11"]);
    const t = report.documental.totals;
    // Ventas de noviembre (días de negocio): 21.600 + 216.000 + 86.400 + 43.200 + 32.400 + 10.800 = 410.400 → INC 8 % = 30.400;
    // menos la devolución de 10.800 (INC 800) de la madrugada del 1-dic.
    expect(t.incGeneradoCents).toBe(29_600_00);
    // Compras de noviembre: 250.000 + 600.000 al 19 % = 161.500; la nota de proveedor del 20-nov y su anulación se netean.
    expect(t.ivaDescontableCents).toBe(161_500_00);
    expect(t.retefuenteCents).toBe(15_000_00 + 4_000_00);
  });

  it("la tendencia reparte igual: el punto de cada mes es su tesela", async () => {
    const trend = await loadTaxesTrend(f.restaurantId, PERIODS["2026-11"]);
    const [oct, nov] = await Promise.all([
      loadTaxesReport(f.restaurantId, PERIODS["2026-10"]),
      loadTaxesReport(f.restaurantId, PERIODS["2026-11"]),
    ]);
    const n = trend.series.inc.length;
    expect(trend.series.inc[n - 1]).toBe(tileValue(nov.documental.totals, "inc"));
    expect(trend.series.inc[n - 2]).toBe(tileValue(oct.documental.totals, "inc"));
    expect(trend.series.iva[n - 2]).toBe(tileValue(oct.documental.totals, "iva"));
  });
});
