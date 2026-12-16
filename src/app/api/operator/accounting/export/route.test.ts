// GET /accounting/export (libros de la pestaña Contabilidad): ventas,
// compras, gastos y PYG del mes en Excel o PDF; el CSV retirado responde 410.
// Textos con el catálogo REAL (`messages/es.json`). Fechas con los valores
// que el sistema escribe (mediodía de Bogotá o instantes, también de noche):
// cada una sale con el día que muestra Libros/Gastos (`displayDay`).
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  ctx: { restaurantId: "r1", country: "CO", userId: "u1" } as
    | { restaurantId: string; country: string; userId: string }
    | { error: string; status: number },
  calls: [] as string[],
  empty: false,
  expenses: [] as unknown[],
}));

vi.mock("@/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("@/lib/erp/access", () => ({
  getErpContext: vi.fn(async () => h.ctx),
  isDenied: (ctx: unknown) => typeof ctx === "object" && ctx !== null && "error" in ctx,
}));
vi.mock("next-intl/server", async () => (await import("@/test/strictIntl")).strictIntlServer());
vi.mock("@/lib/erp/accountingData", () => ({
  accountingMonthRange: vi.fn(async (restaurantId: string, month: string) => {
    h.calls.push(`range:${restaurantId}`);
    return /^\d{4}-\d{2}$/.test(month) ? { from: new Date("2026-11-01T05:00:00Z"), to: new Date("2026-12-01T05:00:00Z") } : null;
  }),
  loadSalesBook: vi.fn(async (restaurantId: string) => {
    h.calls.push(`sales:${restaurantId}`);
    if (h.empty) return { orders: [], creditNotes: [] };
    return {
      orders: [
        {
          // 00:00 del 1 en Bogotá (05:00Z): es del 1.
          paidAt: new Date("2026-11-01T05:00:00Z"),
          shortCode: "A1B2",
          table: { label: null, number: 4 },
          subtotalCents: 8_000_000,
          tipCents: 800_000,
          taxCents: 640_000,
          totalCents: 9_440_000,
          payments: [{ method: "cash" }, { method: "kushki_card" }],
          simpleInvoice: { invoiceNumber: 1201 },
        },
        {
          // 11:30 p. m. del 30 en Bogotá (04:30Z del 1): es del 30, como en pantalla.
          paidAt: new Date("2026-12-01T04:30:00Z"),
          shortCode: "C3D4",
          table: { label: "Barra", number: 9 },
          subtotalCents: 100_000,
          tipCents: 0,
          taxCents: 8_000,
          totalCents: 108_000,
          payments: [{ method: "cash" }],
          simpleInvoice: null,
        },
      ],
      creditNotes: [{ date: "2026-11-05", documentNumber: "NC-7", totalCents: 1_160_000, invoiceNumber: "FE-1199" }],
    };
  }),
  loadPurchasesBook: vi.fn(async (restaurantId: string) => {
    h.calls.push(`purchases:${restaurantId}`);
    if (h.empty) return { rows: [] };
    return {
      rows: [
        {
          // Recepción a las 11:30 p. m. del 30 (instante) → 30/11.
          receivedAt: new Date("2026-12-01T04:30:00Z"),
          number: 12,
          supplierName: "Lácteos del Valle",
          supplierInvoiceNumber: "FV-88",
          receivedCents: 1_000_000,
          ivaCents: 190_000,
          incCents: 0,
          retefuenteCents: 25_000,
          reteIvaCents: 0,
          reteIcaCents: 0,
          // Vencimiento por defecto (recepción + 30 días): instante de noche → día de Bogotá, 30/12.
          invoiceDueAt: new Date("2026-12-31T04:30:00Z"),
          // Pagada a las 11:30 p. m. del 15 (instante) → 15/12.
          paidAt: new Date("2026-12-16T04:30:00Z"),
          nonInventoryReceivedCents: 0,
          nonInventoryIncCents: 0,
          nonInventoryNonDeductibleTaxCents: 0,
        },
        {
          receivedAt: new Date("2026-11-10T15:00:00Z"),
          number: 13,
          supplierName: "Ferretería Ñandú",
          supplierInvoiceNumber: null,
          receivedCents: 0,
          ivaCents: 0,
          incCents: 0,
          retefuenteCents: 0,
          reteIvaCents: 0,
          reteIcaCents: 0,
          invoiceDueAt: null,
          paidAt: null,
          nonInventoryReceivedCents: 4_500_000,
          nonInventoryIncCents: 0,
          nonInventoryNonDeductibleTaxCents: 0,
        },
      ],
    };
  }),
  computeMonthPnl: vi.fn(async (restaurantId: string) => {
    h.calls.push(`pnl:${restaurantId}`);
    if (h.empty) {
      return {
        salesCents: 0, tipsCents: 0, taxesCents: 0, consumptionCents: 0, wasteCents: 0, grossProfitCents: 0, grossMarginPct: null,
        labor: null, expensesByCategory: [], expensesCents: 0, operatingProfitCents: 0, operatingMarginPct: null,
        purchasesReceivedCents: 0, primeCostPct: null, categoryBreakdown: [],
      };
    }
    return {
      salesCents: 10_000_000,
      tipsCents: 0,
      taxesCents: 0,
      consumptionCents: 3_000_000,
      wasteCents: 0,
      grossProfitCents: 7_000_000,
      grossMarginPct: 70,
      labor: null,
      expensesByCategory: [{ category: "", amountCents: 450_000, source: "non_inventory_purchases" }],
      expensesCents: 450_000,
      operatingProfitCents: 6_550_000,
      operatingMarginPct: 65.5,
      purchasesReceivedCents: 0,
      primeCostPct: null,
      categoryBreakdown: [
        { category: "Bebidas", salesCents: 3_000_000, cmvCents: 1_000_000 },
        { category: "Platos", salesCents: 7_000_000, cmvCents: 2_000_000 },
      ],
    };
  }),
}));
vi.mock("@/lib/erp/expenseNumber", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/erp/expenseNumber")>()),
  ensureExpenseNumbers: async () => {},
}));
vi.mock("@/lib/erp/expenseList", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/erp/expenseList")>()),
  expenseListWhere: async (restaurantId: string) => ({ restaurantId }),
}));
vi.mock("@/lib/db", () => ({
  db: {
    restaurant: { findUnique: async () => exportTenant },
    expense: {
      findMany: vi.fn(async (args: { where: { restaurantId: string }; take?: number }) => {
        h.calls.push(`expenses:${args.where.restaurantId}:take=${args.take}`);
        return h.empty ? [] : h.expenses;
      }),
    },
    supplier: { findFirst: async () => null },
    ledgerAccount: {
      findFirst: async () => null,
      findMany: async () => [{ code: "514505", name: "Mantenimiento" }, { code: "529505", name: "Publicidad" }],
    },
  },
}));
vi.mock("@/lib/erp/ledger", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/erp/ledger")>()),
  loadAccountIndex: async () =>
    new Map(["514505", "529505", "519505"].map((c) => [c, { id: c, postable: true, active: true }])),
}));
vi.mock("@/lib/billing/countries", () => ({ getCurrencyForCountry: async () => "COP" }));

import { GET } from "./route";
import { dataRows, exportTenant, headerRow, pdfText, xlsxSheets } from "@/test/exportResponse";
import { keyLikeStrings } from "@/test/strictIntl";
import es from "../../../../../../messages/es.json";

const X = es.accountingExport;
const E = es.opErp;

const get = (qs: string) =>
  (GET as unknown as (r: Request) => Promise<Response>)(new Request(`http://localhost/api/operator/accounting/export?${qs}`));

/** Día de una celda fecha del Excel (se guarda como fecha UTC a medianoche). */
const day = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : v);

const expense = (over: Record<string, unknown>) => ({
  id: "x",
  number: 1,
  date: new Date("2026-11-15T17:00:00Z"),
  category: "Arriendo",
  description: null,
  supplierId: null,
  supplier: null,
  amountCents: 100_000,
  baseCents: 100_000,
  discountCents: 0,
  ivaPct: 0,
  ivaCents: 0,
  ivaDeductible: false,
  incCents: 0,
  retefuenteCents: 0,
  reteIvaCents: 0,
  reteIcaCents: 0,
  payableCents: 100_000,
  paidCents: 100_000,
  paidAt: null,
  dueAt: null,
  documentType: "none",
  documentNumber: null,
  accountCode: null,
  recurring: false,
  ...over,
});

const EXPENSES_QS = "book=expenses&month=2026-11";

beforeEach(() => {
  h.ctx = { restaurantId: "r1", country: "CO", userId: "u1" };
  h.calls = [];
  h.empty = false;
  h.expenses = [
    // Fecha elegida por el operador: mediodía de Bogotá (17:00Z) del día 1.
    expense({ id: "a", number: 1, date: new Date("2026-11-01T17:00:00Z"), category: "=SUMA(A1)", supplier: { name: "Óptica del Norte", taxId: "0012345" } }),
    // La que elige el operador: mediodía de Bogotá (17:00Z) del último día.
    expense({ id: "b", number: 2, date: new Date("2026-11-30T17:00:00Z"), category: "Gas", amountCents: 50_000, baseCents: 50_000, payableCents: 50_000, paidCents: 50_000 }),
  ];
});

describe("GET /accounting/export — libros, gastos y PYG", () => {
  it("sin sesión o sin el módulo: corta antes de consultar", async () => {
    h.ctx = { error: "unauthorized", status: 401 };
    expect((await get("book=sales&month=2026-11&format=xlsx")).status).toBe(401);
    h.ctx = { error: "module_disabled", status: 403 };
    expect((await get("book=pnl&month=2026-11&format=pdf")).status).toBe(403);
    expect(h.calls).toEqual([]);
  });

  it("enlaces viejos al CSV (o sin formato) → 410 antes de consultar; libro o mes inválido → 400", async () => {
    for (const qs of ["book=sales&month=2026-11", "book=sales&month=2026-11&format=csv", "book=expenses&format=csv"]) {
      expect((await get(qs)).status).toBe(410);
    }
    expect(h.calls).toEqual([]);
    expect((await get("book=otro&month=2026-11&format=xlsx")).status).toBe(400);
    expect((await get("book=sales&month=nov&format=xlsx")).status).toBe(400);
  });

  it("libro de ventas: cobros con su día en Bogotá (bordes: 00:00 del 1 y 11:30 p. m. del 30), nota crédito en negativo y total", async () => {
    const res = await get("book=sales&month=2026-11&format=xlsx&restaurantId=otro");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="libro-ventas-2026-11-casa-teresita.xlsx"');
    expect(h.calls).toEqual(["range:r1", "sales:r1"]);
    const [sheet] = await xlsxSheets(res);
    const rows = dataRows(sheet!);
    expect(day(rows[0]![0])).toBe("2026-11-01");
    expect(day(rows[1]![0])).toBe("2026-11-30");
    expect(rows[0]).toContain(94_400);
    expect(rows[0]).toContain(`${E.mCash}, ${E.mKushkiCard}`);
    expect(day(rows[2]![0])).toBe("2026-11-05");
    expect(rows[2]).toContain(-11_600);
    expect(rows.at(-1)).toContain(83_880);
  });

  it("libro de compras: recepción, vencimiento y pago con el día de Bogotá que muestra Libros (también de noche); total a pagar", async () => {
    const [sheet] = await xlsxSheets(await get("book=purchases&month=2026-11&format=xlsx"));
    expect(headerRow(sheet!).length).toBeGreaterThan(8);
    const row = dataRows(sheet!)[0]!;
    expect(row).toContain("OC-0012");
    expect(row).toContain(11_650);
    expect(row.filter((c) => c instanceof Date).map(day)).toEqual(["2026-11-30", "2026-12-30", "2026-12-15"]);
  });

  it("gastos: la lista tal cual (17:00Z del 1 → 01/11, del 30 → 30/11) y las no inventariables en su propia hoja, con la nota que lo explica", async () => {
    const res = await get(`${EXPENSES_QS}&format=xlsx`);
    expect(res.status).toBe(200);
    expect(h.calls).toContain("expenses:r1:take=60001");
    const sheets = await xlsxSheets(res);
    expect(sheets.map((s) => s.name)).toEqual([E.tabExpenses, E.nonInventoryPurchases.slice(0, 31)]);
    const rows = dataRows(sheets[0]!);
    expect(rows.map((r) => day(r[1]) ?? null)).toEqual(["2026-11-01", "2026-11-30", null]);
    // Texto con pinta de fórmula: con «'» delante; el NIT conserva sus ceros.
    expect(rows[0]![2]).toBe("'=SUMA(A1)");
    expect(rows[0]![6]).toBe("0012345");
    // Total con su rótulo en la 1.ª columna (la que el PDF repite al partir la tabla).
    expect(rows.at(-1)![0]).toBe(X.total);
    expect(rows.at(-1)![5]).toBe(1_500);
    const ni = dataRows(sheets[1]!);
    expect(ni[0]).toEqual([expect.any(Date), "Ferretería Ñandú", "OC-0013", 45_000]);
    expect(day(ni[0]![0])).toBe("2026-11-10");
    // La hoja aparte lo dice en el propio archivo.
    expect(sheets[1]!.rows.flat().some((v) => typeof v === "string" && v.includes(E.nonInventoryExportNote))).toBe(true);
  });

  it("gastos de varios ítems: hoja «Detalle por ítem» con la cuenta, el centro, la tarifa y el costo de cada uno (Excel y PDF)", async () => {
    const item = (position: number, description: string, base: number, ivaPct: number, accountCode: string | null, center: string | null) => ({
      position, description, accountCode, costCenterId: center ? `cc-${center}` : null, costCenter: center ? { id: `cc-${center}`, name: center } : null,
      subtotalCents: base, discountPct: null, discountCents: 0, orderDiscountCents: 0, baseCents: base, ivaPct,
      ivaCents: Math.round((base * ivaPct) / 100), incCents: 0, costCents: base,
    });
    h.expenses = [
      expense({
        id: "m", number: 7, date: new Date("2026-11-12T17:00:00Z"), category: "Mantenimiento",
        amountCents: 90_000, baseCents: 90_000, ivaPct: 19, ivaCents: 9_500 + 1_500, ivaDeductible: true, payableCents: 101_000, accountCode: "514505",
        // La cabecera es la que producen sus ítems (cuenta y centro del principal).
        costCenterId: "cc-Cocina",
        lines: [item(0, "Repuesto", 50_000, 19, "514505", "Cocina"), item(1, "Volantes", 30_000, 5, "529505", "Salón"), item(2, "Gas", 10_000, 0, null, null)],
      }),
      expense({ id: "s", number: 8, date: new Date("2026-11-13T17:00:00Z"), category: "Gas", amountCents: 50_000, baseCents: 50_000, payableCents: 50_000 }),
    ];
    const sheets = await xlsxSheets(await get(`${EXPENSES_QS}&format=xlsx`));
    expect(sheets.map((s) => s.name)).toEqual([E.tabExpenses, E.expensesItemsSection, E.nonInventoryPurchases.slice(0, 31)]);
    // La hoja de gastos no cambia: una fila por gasto.
    expect(dataRows(sheets[0]!).filter((r) => r[0] === "G-0007")).toHaveLength(1);
    const items = dataRows(sheets[1]!);
    expect(headerRow(sheets[1]!)).toEqual([E.csvExpenseNumber, E.csvDate, E.csvCategory, E.csvItem, E.csvAccount, E.csvCostCenter, E.csvSubtotal, E.csvDiscount, E.csvNet, E.csvIvaRate, E.csvIva, E.csvInc, E.csvCost]);
    expect(items.slice(0, 4).map((r) => [r[0], r[3], r[4], r[5], r[8], r[10], r[12]])).toEqual([
      ["G-0007", "Repuesto", "514505 · Mantenimiento", "Cocina", 500, 95, 500],
      ["G-0007", "Volantes", "529505 · Publicidad", "Salón", 300, 15, 300],
      // Sin cuenta fijada: la que deduce de la categoría del gasto (la que usa el motor).
      ["G-0007", "Gas", "514505 · Mantenimiento", undefined, 100, 0, 100],
      // El gasto de una línea también sale (su cabecera como un ítem).
      ["G-0008", undefined, expect.any(String), undefined, 500, 0, 500],
    ]);
    // Σ costo de los ítems = Σ «Monto» de la hoja de gastos.
    expect(items.at(-1)![12]).toBe(1_400);
    expect(dataRows(sheets[0]!).at(-1)![5]).toBe(1_400);
    const { text: pdf } = await pdfText(await get(`${EXPENSES_QS}&format=pdf`));
    expect(pdf).toContain(E.expensesItemsSection);
    expect(pdf).toContain("Volantes");
  });

  it("gastos: más que el límite del formato → 413 sin armar el archivo", async () => {
    h.expenses = Array.from({ length: 6_001 }, (_, i) => expense({ id: `e${i}`, number: i + 1 }));
    const res = await get(`${EXPENSES_QS}&format=pdf`);
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: "too_large", limit: 6_000 });
  });

  it("PYG: ventas por categoría en el orden pedido y el orden visible en la cabecera del PDF", async () => {
    const xlsx = await get("book=pnl&month=2026-11&format=xlsx&sort=category&dir=asc");
    const sheets = await xlsxSheets(xlsx);
    expect(sheets).toHaveLength(2);
    expect(dataRows(sheets[1]!).map((r) => r[0])).toEqual(["Bebidas", "Platos", E.catTotal]);
    const desc = await xlsxSheets(await get("book=pnl&month=2026-11&format=xlsx&sort=sales&dir=desc"));
    expect(dataRows(desc[1]!).map((r) => r[0])).toEqual(["Platos", "Bebidas", E.catTotal]);
    const pdf = await get("book=pnl&month=2026-11&format=pdf&sort=sales&dir=desc");
    expect(pdf.headers.get("content-disposition")).toBe('attachment; filename="pyg-2026-11-casa-teresita.pdf"');
    const { text } = await pdfText(pdf);
    expect(text).toContain(E.tableSortMobileLabel);
    expect(text).toContain(E.catColSales);
    expect(text).toContain(E.nonInventoryPurchases);
  });

  for (const book of ["sales", "purchases", "expenses", "pnl"] as const) {
    const qs = book === "expenses" ? EXPENSES_QS : `book=${book}&month=2026-11`;

    it(`${book}: ningún texto con pinta de clave sin traducir (Excel y PDF)`, async () => {
      const sheets = await xlsxSheets(await get(`${qs}&format=xlsx`));
      const xlsxText = sheets.flatMap((s) => [s.name, ...s.rows.flat().map((v) => (v == null ? "" : String(v)))]).join(" ");
      expect(keyLikeStrings(xlsxText)).toEqual([]);
      expect(keyLikeStrings((await pdfText(await get(`${qs}&format=pdf`))).text)).toEqual([]);
    });

    it(`${book} sin datos: Excel válido con encabezados y «sin datos»; PDF que lo dice`, async () => {
      h.empty = true;
      const sheets = await xlsxSheets(await get(`${qs}&format=xlsx`));
      expect(sheets.length).toBeGreaterThan(0);
      for (const sheet of sheets) {
        expect(headerRow(sheet).filter(Boolean).length).toBeGreaterThan(0);
        expect(dataRows(sheet).flat()).toContain(X.noRows);
      }
      expect((await pdfText(await get(`${qs}&format=pdf`))).text).toContain(X.noRows);
    });
  }
});
