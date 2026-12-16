import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RetentionLedgerLine } from "@/lib/erp/reports/taxesDetail";
import type { ExpenseTaxInput, PurchaseTaxInput, SaleTaxInput } from "@/lib/erp/reports/taxesDocuments";
import type { TaxAccount } from "@/lib/erp/reports/taxesModel";
import type { EngineEntry, EngineOrder } from "@/lib/erp/reports/taxesReconcile";

/**
 * `GET /api/operator/reports/taxes-aux` — los auxiliares del despliegue:
 *   1. el gate corta antes de consultar;
 *   2. la query se valida (fechas, nodo, página, tamaño, formato);
 *   3. el período llega a las consultas (mismos filtros que la página);
 *   4. el JSON pagina y `totals` suma TODAS las filas = el renglón;
 *   5. un nodo desconocido es 404; una revisión trae sus filas;
 *   6. CSV y Excel del renglón y de todo el despliegue.
 * Las capas de consultas están mockeadas: se prueba la ruta y la composición.
 */
const h = vi.hoisted(() => {
  const state = {
    ctx: { restaurantId: "r1", country: "CO", userId: "u1" } as
      | { restaurantId: string; country: string; userId: string }
      | { error: string; status: number },
    sales: [] as SaleTaxInput[],
    purchases: [] as PurchaseTaxInput[],
    expenses: [] as ExpenseTaxInput[],
    lines: [] as RetentionLedgerLine[],
    accounts: [] as TaxAccount[],
    orders: [] as EngineOrder[],
    entries: [] as EngineEntry[],
    calls: [] as { fn: string; from: string; to: string }[],
  };
  const track = (fn: string, from: Date, to: Date) => state.calls.push({ fn, from: from.toISOString(), to: to.toISOString() });
  return {
    state,
    getErpContext: vi.fn(async () => state.ctx),
    loadSaleTaxDocs: vi.fn(async (_r: string, from: Date, to: Date) => {
      track("sales", from, to);
      return state.sales.filter((s) => Date.parse(s.dateIso) >= from.getTime() && Date.parse(s.dateIso) < to.getTime());
    }),
    loadPurchaseTaxDocs: vi.fn(async (_r: string, from: Date, to: Date) => {
      track("purchases", from, to);
      return state.purchases;
    }),
    loadExpenseTaxDocs: vi.fn(async (_r: string, from: Date, to: Date) => {
      track("expenses", from, to);
      return state.expenses;
    }),
    loadTaxLedgerLines: vi.fn(async (_r: string, from: Date, to: Date) => {
      track("ledger", from, to);
      return state.lines;
    }),
  };
});

vi.mock("@/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("@/lib/billing/countries", () => ({ getCurrencyForCountry: async () => "COP" }));
vi.mock("@/lib/erp/access", () => ({
  getErpContext: h.getErpContext,
  isDenied: (ctx: unknown) => typeof ctx === "object" && ctx !== null && "error" in ctx,
}));
vi.mock("@/lib/erp/reports/taxesQueries", () => ({
  loadSaleTaxDocs: h.loadSaleTaxDocs,
  loadPurchaseTaxDocs: h.loadPurchaseTaxDocs,
  loadExpenseTaxDocs: h.loadExpenseTaxDocs,
  loadCreditNoteTaxDocs: vi.fn(async () => []),
  loadRefundsCents: vi.fn(async () => 0),
  loadCurrentSalesTax: vi.fn(async () => ({ kind: "inc", pct: 8 })),
  loadTaxAccounts: vi.fn(async () => h.state.accounts),
  loadTaxLedgerLines: h.loadTaxLedgerLines,
  // Facturas emitidas antes de cobrar y sin cobrar: ninguna en estos casos.
  loadPendingPaymentSaleDocs: vi.fn(async () => []),
}));
vi.mock("@/lib/erp/reports/taxesDrillQueries", () => ({
  loadDrillTenant: vi.fn(async () => ({
    cutoffHour: 5,
    purchaseIvaDeductible: false,
    salesTaxKind: "inc",
    salesTaxPct: 8,
    uvtCents: 5_237_400,
  })),
  loadRetentionConceptsFull: vi.fn(async () => []),
  loadEngineOrders: vi.fn(async () => ({ orders: h.state.orders })),
  loadEngineEntries: vi.fn(async () => h.state.entries),
  loadDianInvoiceStates: vi.fn(async () => new Map([["i2", { state: "rejected", lastError: "FAK24" }]])),
  loadDianCreditNotes: vi.fn(async () => []),
  loadSaleTaxTrendDocs: vi.fn(async () => []),
}));
// Catálogo REAL: una clave que no exista en messages/es.json hace fallar la prueba.
vi.mock("next-intl/server", async () => (await import("@/test/strictIntl")).strictIntlServer());

vi.mock("@/lib/db", () => ({ db: { restaurant: { findUnique: async () => exportTenant } } }));

import { clearTaxesDrillCache } from "@/lib/erp/reports/taxesDrillReport";
import { dataRows, exportTenant, headerRow, pdfText, xlsxSheets } from "@/test/exportResponse";
import { GET } from "./route";
import es from "../../../../../../messages/es.json";

function get(query: string): Promise<Response> {
  const req = new Request(`http://localhost/api/operator/reports/taxes-aux${query}`);
  return (GET as unknown as (r: Request) => Promise<Response>)(req);
}

const sale = (i: number, day: string, tax: number): SaleTaxInput => ({
  invoiceId: `i${i}`,
  document: `FE${i}`,
  dateIso: `${day}T20:00:00.000Z`,
  taxKind: "inc",
  taxPct: 8,
  baseCents: tax * 12.5,
  taxCents: tax,
  customer: null,
});

beforeEach(() => {
  clearTaxesDrillCache();
  h.state.ctx = { restaurantId: "r1", country: "CO", userId: "u1" };
  h.state.calls = [];
  h.state.sales = Array.from({ length: 7 }, (_, i) => sale(i + 1, `2026-08-${String(i + 2).padStart(2, "0")}`, 800 * (i + 1)));
  h.state.purchases = [];
  h.state.expenses = [];
  h.state.accounts = [{ code: "241205", name: "INC", type: "pasivo" }];
  h.state.lines = [
    {
      id: "l1",
      entryId: "e-m",
      accountCode: "241205",
      debitCents: 0,
      creditCents: 1_000,
      dateIso: "2026-08-20T05:00:00.000Z",
      voucherNumber: 12,
      source: "manual",
      status: "posted",
    },
  ];
  h.state.orders = h.state.sales.map((s) => ({
    orderId: `o-${s.invoiceId}`,
    shortCode: null,
    paidAtIso: s.dateIso,
    status: "paid",
    invoiceId: s.invoiceId,
    slice: { kind: "inc" as const, pct: 8, baseCents: s.baseCents, taxCents: s.taxCents },
  }));
  h.state.entries = [{ id: "e-2026-08-02", source: "sale", day: "2026-08-02", voucher: null }];
});

describe("gate y validación", () => {
  it("sin acceso corta antes de consultar", async () => {
    h.state.ctx = { error: "forbidden", status: 403 };
    const r = await get("?desde=2026-08-01&hasta=2026-08-31&nodo=inc-ventas-8");
    expect(r.status).toBe(403);
    expect(h.state.calls).toEqual([]);
  });

  it.each([
    "?desde=2026-08-01&hasta=2026-08-31",
    "?desde=2026-08-01&hasta=2026-08-31&nodo=inc%20ventas",
    "?desde=2026-02-31&nodo=inc-ventas-8",
    "?desde=2026-08-01&hasta=2026-08-31&nodo=inc-ventas-8&size=500",
    "?desde=2026-08-01&hasta=2026-08-31&nodo=inc-ventas-8&page=0",
    "?desde=2026-08-01&hasta=2026-08-31&nodo=inc-ventas-8&format=docx",
    "?desde=2026-08-01&hasta=2026-08-31&nodo=todo",
    "?desde=2026-08-31&hasta=2026-08-01&nodo=inc-ventas-8",
  ])("400 con %s", async (q) => {
    expect((await get(q)).status).toBe(400);
  });

  it("nodo desconocido → 404", async () => {
    expect((await get("?desde=2026-08-01&hasta=2026-08-31&nodo=iva-ventas-19")).status).toBe(404);
  });
});

describe("JSON paginado", () => {
  it("las filas de un renglón documental, con su asiento y la marca DIAN; totals de todas las filas", async () => {
    const r = await get("?desde=2026-08-01&hasta=2026-08-31&nodo=inc-ventas-8&size=3&page=1");
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j).toMatchObject({ node: "inc-ventas-8", kind: "docs", page: 1, pages: 3, size: 3, total: 7 });
    expect(j.totals).toEqual({ count: 7, amountCents: 800 * 28, baseCents: 800 * 28 * 12.5 });
    expect(j.rows.map((x: { docId: string }) => x.docId)).toEqual(["i1", "i2", "i3"]);
    expect(j.rows[0]).toMatchObject({ kind: "doc", entryId: "e-2026-08-02", document: "FE1" });
    expect(j.rows[1].flags).toEqual(["dianRejected", "noEntry"]);
  });

  it("gastos: su IVA descontable y su retención por concepto, con enlace al gasto y el asiento del día", async () => {
    h.state.expenses = [
      {
        expenseId: "g1",
        document: "FE-901",
        dateIso: "2026-08-15T17:00:00.000Z",
        category: "Mantenimiento",
        documentType: "e_invoice",
        supplierName: "Refrigeración Andina",
        supplierTaxId: "901944469-1",
        baseCents: 100_000,
        ivaPct: 19,
        ivaCents: 19_000,
        nonDeductibleIvaCents: 0,
        incCents: 0,
        retefuenteCents: 4_000,
        reteIvaCents: 0,
        reteIcaCents: 0,
        retentions: [{ kind: "retefuente", name: "Servicios (4%)", rateBps: 400, baseCents: 100_000, amountCents: 4_000 }],
        href: "/operator/contabilidad?tab=expenses&month=2026-08&expense=g1",
      },
    ];
    h.state.entries = [...h.state.entries, { id: "e-gastos-15", source: "expense", day: "2026-08-15", voucher: null }];
    const iva = await (await get("?desde=2026-08-01&hasta=2026-08-31&nodo=iva-gastos-19")).json();
    expect(iva).toMatchObject({ kind: "docs", total: 1, totals: { amountCents: -19_000 } });
    expect(iva.rows[0]).toMatchObject({ docKind: "expense", docId: "g1", document: "FE-901", entryId: "e-gastos-15", grossTaxCents: 19_000, nonDeductibleCents: 0 });
    const ret = await (await get("?desde=2026-08-01&hasta=2026-08-31&nodo=retefuente-gastos-400")).json();
    expect(ret.rows[0]).toMatchObject({ conceptName: "Servicios (4%)", amountCents: 4_000, baseCents: 100_000 });
    expect(h.state.calls.find((c) => c.fn === "expenses")).toEqual({
      fn: "expenses",
      from: "2026-08-01T00:00:00.000Z",
      to: "2026-09-01T00:00:00.000Z",
    });
  });

  it("la página pedida de más se acota a la última", async () => {
    const j = await (await get("?desde=2026-08-01&hasta=2026-08-31&nodo=inc-ventas-8&size=3&page=9")).json();
    expect(j.page).toBe(3);
    expect(j.rows).toHaveLength(1);
  });

  it("el período llega a las consultas: ventas y compras por día de negocio (del 1 a las 05:00 al 1 siguiente a las 05:00), el libro por día calendario", async () => {
    await get("?desde=2026-08-01&hasta=2026-08-31&nodo=inc-ventas-8");
    for (const fn of ["sales", "purchases"]) {
      expect(h.state.calls.find((c) => c.fn === fn)).toEqual({
        fn,
        from: "2026-08-01T10:00:00.000Z",
        to: "2026-09-01T10:00:00.000Z",
      });
    }
    expect(h.state.calls.find((c) => c.fn === "ledger")).toEqual({
      fn: "ledger",
      from: "2026-08-01T00:00:00.000Z",
      to: "2026-09-01T00:00:00.000Z",
    });
  });

  it("las líneas del libro de un renglón y las filas de una revisión", async () => {
    const book = await (await get("?desde=2026-08-01&hasta=2026-08-31&nodo=inc-libro-manual")).json();
    expect(book).toMatchObject({ kind: "ledger", total: 1, totals: { amountCents: 1_000 } });
    expect(book.rows[0]).toMatchObject({ voucher: "#000012", source: "manual" });
    const check = await (await get("?desde=2026-08-01&hasta=2026-08-31&nodo=alerta-dianRechazada")).json();
    expect(check).toMatchObject({ kind: "check", total: 1 });
    expect(check.rows[0]).toMatchObject({ docId: "i2", memo: "FAK24" });
    expect((await get("?desde=2026-08-01&hasta=2026-08-31&nodo=alerta-noExiste")).status).toBe(404);
  });

  it("la segunda consulta del mismo período sale de la caché (misma foto que la página)", async () => {
    await get("?desde=2026-08-01&hasta=2026-08-31&nodo=inc-ventas-8");
    const before = h.state.calls.length;
    await get("?desde=2026-08-01&hasta=2026-08-31&nodo=inc-libro-manual");
    expect(h.state.calls.length).toBe(before);
  });
});

describe("exportación", () => {
  it("CSV retirado: 410 explícito", async () => {
    const r = await get("?desde=2026-08-01&hasta=2026-08-31&nodo=inc-ventas-8&format=csv");
    expect(r.status).toBe(410);
  });

  it("Excel de un renglón: cabecera del comercio, filas con importes numéricos", async () => {
    const r = await get("?desde=2026-08-01&hasta=2026-08-31&nodo=inc-ventas-8&format=xlsx");
    expect(r.status).toBe(200);
    expect(r.headers.get("Content-Disposition")).toBe(
      'attachment; filename="impuestos-auxiliares-2026-08-01-a-2026-08-31-inc-ventas-8-casa-teresita.xlsx"',
    );
    const [sheet] = await xlsxSheets(r);
    expect(sheet!.name).toBe("Auxiliares");
    expect(sheet!.rows[0]![0]).toBe("Casa Teresita");
    const rows = dataRows(sheet!);
    expect(rows.some((row) => row.includes("FE1"))).toBe(true);
    expect(rows.some((row) => row.includes(8))).toBe(true);
    expect(headerRow(sheet!).length).toBeGreaterThan(3);
    // Factura: la fecha (fecha de verdad) y al lado su HORA de Bogotá, como la pantalla.
    expect(headerRow(sheet!).slice(0, 2)).toEqual([es.opReportDrill.colDate, es.opReportDrill.colTime]);
    const fe1 = rows.find((row) => row.includes("FE1"))!;
    expect(fe1[0]).toBeInstanceOf(Date);
    expect(fe1[1]).toMatch(/^\d{2}:\d{2}$/);
    // Con hora de corte 5, la cabecera dice de qué hora a qué hora va cada día.
    const head = sheet!.rows.slice(0, 6).flat().map(String).join(" ");
    expect(head).toContain(es.opImpuestosRep.businessDayLabel);
    expect(head).toMatch(/5:00\s?a\.\s?m\./);
  });

  it("Excel de todo el despliegue: resumen, documentos, libro y revisiones", async () => {
    const r = await get("?desde=2026-08-01&hasta=2026-08-31&nodo=todo&format=xlsx");
    expect(r.status).toBe(200);
    expect(r.headers.get("Content-Type")).toContain("spreadsheetml");
    const sheets = await xlsxSheets(r);
    expect(sheets.map((w) => w.name)).toEqual(["Resumen", "Documentos", "Libro", "Revisar"]);
    // Las mismas 7 filas de documentos que antes (8 con el encabezado).
    expect(dataRows(sheets[1]!)).toHaveLength(7);
  });

  it("PDF de todo el despliegue", async () => {
    const r = await get("?desde=2026-08-01&hasta=2026-08-31&nodo=todo&format=pdf");
    expect(r.headers.get("Content-Type")).toBe("application/pdf");
    const { text } = await pdfText(r);
    expect(text).toContain("Impuestos del período");
    expect(text).toContain("Documentos");
  });
});

describe("sin datos", () => {
  it("período sin impuestos: todas las hojas con encabezados y «sin datos»; el PDF lo dice", async () => {
    h.state.sales = [];
    h.state.purchases = [];
    h.state.expenses = [];
    h.state.lines = [];
    h.state.orders = [];
    h.state.entries = [];
    const sheets = await xlsxSheets(await get("?desde=2026-08-01&hasta=2026-08-31&nodo=todo&format=xlsx"));
    expect(sheets.length).toBeGreaterThan(0);
    for (const sheet of sheets) {
      expect(headerRow(sheet).filter(Boolean).length).toBeGreaterThan(0);
      expect(dataRows(sheet).flat()).toContain("Sin datos para este periodo.");
    }
    expect((await pdfText(await get("?desde=2026-08-01&hasta=2026-08-31&nodo=todo&format=pdf"))).text).toContain("Sin datos para este periodo.");
  });
});
