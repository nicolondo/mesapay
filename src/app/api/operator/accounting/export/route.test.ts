// GET /accounting/export (libros de la pestaña Contabilidad): ventas,
// compras y PYG del mes en Excel o PDF; el CSV retirado responde 410.
// Los gastos se prueban contra la base en `integration/expense-*.test.ts`.
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  ctx: { restaurantId: "r1", country: "CO", userId: "u1" } as
    | { restaurantId: string; country: string; userId: string }
    | { error: string; status: number },
  calls: [] as string[],
}));

vi.mock("@/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("@/lib/erp/access", () => ({
  getErpContext: vi.fn(async () => h.ctx),
  isDenied: (ctx: unknown) => typeof ctx === "object" && ctx !== null && "error" in ctx,
}));
vi.mock("next-intl/server", () => ({
  getLocale: vi.fn(async () => "es"),
  getTranslations: vi.fn(async () => {
    const t = (key: string, values?: Record<string, unknown>) => (values ? `[${key}:${Object.values(values).join(",")}]` : `[${key}]`);
    t.has = () => true;
    return t;
  }),
}));
vi.mock("@/lib/erp/accountingData", () => ({
  accountingMonthRange: vi.fn(async (restaurantId: string, month: string) => {
    h.calls.push(`range:${restaurantId}`);
    return /^\d{4}-\d{2}$/.test(month) ? { from: new Date("2026-11-01T05:00:00Z"), to: new Date("2026-12-01T05:00:00Z") } : null;
  }),
  loadSalesBook: vi.fn(async (restaurantId: string) => {
    h.calls.push(`sales:${restaurantId}`);
    return {
      orders: [
        {
          paidAt: new Date("2026-11-02T20:00:00Z"),
          shortCode: "A1B2",
          table: { label: null, number: 4 },
          subtotalCents: 8_000_000,
          tipCents: 800_000,
          taxCents: 640_000,
          totalCents: 9_440_000,
          payments: [{ method: "cash" }, { method: "kushki_card" }],
          simpleInvoice: { invoiceNumber: 1201 },
        },
      ],
      creditNotes: [{ date: "2026-11-05", documentNumber: "NC-7", totalCents: 1_160_000, invoiceNumber: "FE-1199" }],
    };
  }),
  loadPurchasesBook: vi.fn(async (restaurantId: string) => {
    h.calls.push(`purchases:${restaurantId}`);
    return {
      rows: [
        {
          receivedAt: new Date("2026-11-03T15:00:00Z"),
          number: 12,
          supplierName: "Lácteos del Valle",
          supplierInvoiceNumber: "FV-88",
          receivedCents: 1_000_000,
          ivaCents: 190_000,
          incCents: 0,
          retefuenteCents: 25_000,
          reteIvaCents: 0,
          reteIcaCents: 0,
          invoiceDueAt: new Date("2026-12-03T00:00:00Z"),
          paidAt: null,
        },
      ],
    };
  }),
  computeMonthPnl: vi.fn(async (restaurantId: string) => {
    h.calls.push(`pnl:${restaurantId}`);
    return {
      salesCents: 10_000_000,
      tipsCents: 0,
      taxesCents: 0,
      consumptionCents: 3_000_000,
      wasteCents: 0,
      grossProfitCents: 7_000_000,
      grossMarginPct: 70,
      labor: null,
      expensesByCategory: [],
      expensesCents: 0,
      operatingProfitCents: 7_000_000,
      operatingMarginPct: 70,
      purchasesReceivedCents: 0,
      primeCostPct: null,
      categoryBreakdown: [
        { category: "Bebidas", salesCents: 3_000_000, cmvCents: 1_000_000 },
        { category: "Platos", salesCents: 7_000_000, cmvCents: 2_000_000 },
      ],
    };
  }),
}));
vi.mock("@/lib/db", () => ({ db: { restaurant: { findUnique: async () => exportTenant } } }));
vi.mock("@/lib/billing/countries", () => ({ getCurrencyForCountry: async () => "COP" }));

import { GET } from "./route";
import { dataRows, exportTenant, headerRow, pdfText, xlsxSheets } from "@/test/exportResponse";

const get = (qs: string) =>
  (GET as unknown as (r: Request) => Promise<Response>)(new Request(`http://localhost/api/operator/accounting/export?${qs}`));

beforeEach(() => {
  h.ctx = { restaurantId: "r1", country: "CO", userId: "u1" };
  h.calls = [];
});

describe("GET /accounting/export — libros y PYG", () => {
  it("sin sesión o sin el módulo: corta antes de consultar", async () => {
    h.ctx = { error: "unauthorized", status: 401 };
    expect((await get("book=sales&month=2026-11&format=xlsx")).status).toBe(401);
    h.ctx = { error: "module_disabled", status: 403 };
    expect((await get("book=pnl&month=2026-11&format=pdf")).status).toBe(403);
    expect(h.calls).toEqual([]);
  });

  it("enlaces viejos al CSV (o sin formato) → 410; libro o mes inválido → 400", async () => {
    for (const qs of ["book=sales&month=2026-11", "book=sales&month=2026-11&format=csv", "book=expenses&format=csv"]) {
      expect((await get(qs)).status).toBe(410);
    }
    expect((await get("book=otro&month=2026-11&format=xlsx")).status).toBe(400);
    expect((await get("book=sales&month=nov&format=xlsx")).status).toBe(400);
  });

  it("libro de ventas: importes numéricos, nota crédito en negativo y total; sólo del comercio de la sesión", async () => {
    const res = await get("book=sales&month=2026-11&format=xlsx&restaurantId=otro");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="libro-ventas-2026-11-casa-teresita.xlsx"');
    expect(h.calls).toEqual(["range:r1", "sales:r1"]);
    const [sheet] = await xlsxSheets(res);
    const rows = dataRows(sheet!);
    expect(rows[0]).toContain(94_400);
    // Medios de pago traducidos y unidos («Efectivo, Tarjeta»).
    expect(rows[0]!.some((c) => typeof c === "string" && /^\[\w+\], \[\w+\]$/.test(c))).toBe(true);
    expect(rows[1]).toContain(-11_600);
    expect(rows.at(-1)).toContain(82_800);
  });

  it("libro de compras: total a pagar = neto + IVA + INC − retenciones", async () => {
    const res = await get("book=purchases&month=2026-11&format=xlsx");
    const [sheet] = await xlsxSheets(res);
    expect(headerRow(sheet!).length).toBeGreaterThan(8);
    const rows = dataRows(sheet!);
    expect(rows[0]).toContain("OC-0012");
    expect(rows[0]).toContain(11_650);
  });

  it("PYG: ventas por categoría en el orden pedido y el orden visible en la cabecera del PDF", async () => {
    const xlsx = await get("book=pnl&month=2026-11&format=xlsx&sort=category&dir=asc");
    const sheets = await xlsxSheets(xlsx);
    expect(sheets).toHaveLength(2);
    expect(dataRows(sheets[1]!).map((r) => r[0])).toEqual(["Bebidas", "Platos", "[catTotal]"]);
    const desc = await xlsxSheets(await get("book=pnl&month=2026-11&format=xlsx&sort=sales&dir=desc"));
    expect(dataRows(desc[1]!).map((r) => r[0])).toEqual(["Platos", "Bebidas", "[catTotal]"]);
    const pdf = await get("book=pnl&month=2026-11&format=pdf&sort=sales&dir=desc");
    expect(pdf.headers.get("content-disposition")).toBe('attachment; filename="pyg-2026-11-casa-teresita.pdf"');
    const { text } = await pdfText(pdf);
    expect(text).toContain("[tableSortMobileLabel]");
    expect(text).toContain("[catColSales]");
  });
});
