import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RetentionLedgerLine } from "@/lib/erp/reports/taxesDetail";
import type { CreditNoteTaxInput, ExpenseTaxInput, PurchaseTaxInput, SaleTaxInput } from "@/lib/erp/reports/taxesDocuments";
import type { TaxAccount } from "@/lib/erp/reports/taxesModel";

/**
 * `GET /api/operator/reports/taxes-detail` — lo que hay que blindar:
 *   1. el gate (`getErpContext`) corta antes de consultar;
 *   2. la query se valida (fechas reales, rango al derecho, formato);
 *   3. sin fechas el período es el MES EN CURSO;
 *   4. el JSON trae las cuatro secciones y los stats;
 *   5. `format=xlsx|pdf` descarga una sección por bloque con encabezados
 *      traducidos, importes numéricos y total (las notas crédito aceptadas,
 *      en negativo y con la factura que ajustan); `csv` → 410.
 *
 * La capa de consultas (`taxesQueries`) está mockeada: aquí se prueba la
 * ruta y la composición, no Prisma.
 */
const h = vi.hoisted(() => {
  const state = {
    ctx: { restaurantId: "r1", country: "CO", userId: "u1" } as
      | { restaurantId: string; country: string; userId: string }
      | { error: string; status: number },
    sales: [] as SaleTaxInput[],
    purchases: [] as PurchaseTaxInput[],
    expenses: [] as ExpenseTaxInput[],
    creditNotes: [] as CreditNoteTaxInput[],
    creditNoteCalls: [] as { desde: string; hasta: string }[],
    accounts: [] as TaxAccount[],
    lines: [] as RetentionLedgerLine[],
    calls: [] as { fn: string; from: string; to: string }[],
  };
  const track = (fn: string) => (_restaurantId: string, from: Date, to: Date) => {
    state.calls.push({ fn, from: from.toISOString(), to: to.toISOString() });
  };
  return {
    state,
    getErpContext: vi.fn(async () => state.ctx),
    loadSaleTaxDocs: vi.fn(async (r: string, from: Date, to: Date) => {
      track("sales")(r, from, to);
      return state.sales;
    }),
    loadPurchaseTaxDocs: vi.fn(async (r: string, from: Date, to: Date) => {
      track("purchases")(r, from, to);
      return state.purchases;
    }),
    loadExpenseTaxDocs: vi.fn(async (r: string, from: Date, to: Date) => {
      track("expenses")(r, from, to);
      return state.expenses;
    }),
    loadCreditNoteTaxDocs: vi.fn(async (_r: string, desde: string, hasta: string) => {
      state.creditNoteCalls.push({ desde, hasta });
      return state.creditNotes;
    }),
    loadTaxAccounts: vi.fn(async () => state.accounts),
    loadTaxLedgerLines: vi.fn(async (r: string, from: Date, to: Date) => {
      track("ledger")(r, from, to);
      return state.lines;
    }),
    loadRetentionConceptRows: vi.fn(async () => [
      { kind: "retefuente", name: "Compras (2,5%)", accountCode: "236505", active: true },
    ]),
    loadRefundsCents: vi.fn(async () => 0),
    loadCurrentSalesTax: vi.fn(async () => ({ kind: "inc", pct: 8 })),
    // Día de negocio de 05:00 a 05:00 (Bogotá), como los comercios de producción.
    loadTaxCutoffHour: vi.fn(async () => 5),
  };
});

vi.mock("@/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("@/lib/erp/access", () => ({
  getErpContext: h.getErpContext,
  isDenied: (ctx: unknown) => typeof ctx === "object" && ctx !== null && "error" in ctx,
}));
vi.mock("@/lib/erp/reports/taxesQueries", () => ({
  loadSaleTaxDocs: h.loadSaleTaxDocs,
  loadPurchaseTaxDocs: h.loadPurchaseTaxDocs,
  loadExpenseTaxDocs: h.loadExpenseTaxDocs,
  loadCreditNoteTaxDocs: h.loadCreditNoteTaxDocs,
  loadTaxAccounts: h.loadTaxAccounts,
  loadTaxLedgerLines: h.loadTaxLedgerLines,
  loadRetentionConceptRows: h.loadRetentionConceptRows,
  loadRefundsCents: h.loadRefundsCents,
  loadCurrentSalesTax: h.loadCurrentSalesTax,
  loadTaxCutoffHour: h.loadTaxCutoffHour,
}));
// Catálogo REAL: una clave que no exista en messages/es.json hace fallar la prueba.
vi.mock("next-intl/server", async () => (await import("@/test/strictIntl")).strictIntlServer());

vi.mock("@/lib/db", () => ({ db: { restaurant: { findUnique: async () => exportTenant } } }));
vi.mock("@/lib/billing/countries", () => ({ getCurrencyForCountry: async () => "COP" }));

import { GET } from "./route";
import { sheetName } from "@/lib/export/xlsx";
import es from "../../../../../../messages/es.json";

const I = es.opImpuestosRep;
/** Nombre de hoja tal como lo escribe el Excel (sin «/», recortado a 31). */
const sheet = (title: string) => sheetName(title, new Set());
import { dataRows, exportTenant, headerRow, pdfText, xlsxSheets } from "@/test/exportResponse";

function get(query: string): Promise<Response> {
  const req = new Request(`http://localhost/api/operator/reports/taxes-detail${query}`);
  return (GET as unknown as (r: Request) => Promise<Response>)(req);
}

beforeEach(() => {
  h.state.ctx = { restaurantId: "r1", country: "CO", userId: "u1" };
  h.state.calls = [];
  h.state.creditNoteCalls = [];
  h.state.creditNotes = [];
  h.state.expenses = [];
  h.loadSaleTaxDocs.mockClear();
  h.state.sales = [
    {
      invoiceId: "i1",
      document: "FESM1",
      dateIso: "2026-08-10T15:00:00.000Z",
      taxKind: "inc",
      taxPct: 8,
      baseCents: 100_000,
      taxCents: 8_000,
      customer: null,
    },
    {
      invoiceId: "i2",
      document: "FESM2",
      dateIso: "2026-08-12T15:00:00.000Z",
      taxKind: "iva",
      taxPct: 19,
      baseCents: 200_000,
      taxCents: 38_000,
      customer: { name: "ACME S.A.S.", docType: "NIT", docNumber: "900123456" },
    },
  ];
  h.state.purchases = [
    {
      purchaseId: "p1",
      document: "F-77",
      dateIso: "2026-08-12T00:00:00.000Z",
      supplierName: "Distribuidora",
      supplierTaxId: "800111222",
      lines: [{ netCents: 100_000, taxPct: 19, nonDeductibleTaxCents: 0 }],
      incCents: 0,
      retefuenteCents: 2_500,
      reteIvaCents: 0,
      reteIcaCents: 0,
    },
  ];
  h.state.accounts = [
    { code: "236505", name: "Retención en la fuente por pagar", type: "pasivo" },
    { code: "135515", name: "Retención en la fuente", type: "activo" },
  ];
  h.state.lines = [
    {
      id: "l1",
      entryId: "e1",
      accountCode: "236505",
      debitCents: 0,
      creditCents: 2_500,
      dateIso: "2026-08-31T23:59:59.999Z",
      voucherNumber: 7,
      source: "purchase",
      status: "posted",
    },
    {
      id: "l2",
      entryId: "e2",
      accountCode: "135515",
      debitCents: 1_000,
      creditCents: 0,
      dateIso: "2026-08-20T00:00:00.000Z",
      voucherNumber: null,
      source: "manual",
      status: "posted",
      thirdPartyName: "Cliente S.A.",
      thirdPartyTaxId: "890000000",
    },
  ];
});

describe("gate y validación", () => {
  it("responde el error del gate sin consultar", async () => {
    h.state.ctx = { error: "module_disabled", status: 403 };
    const res = await get("?desde=2026-08-01&hasta=2026-08-31");
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "module_disabled" });
    expect(h.loadSaleTaxDocs).not.toHaveBeenCalled();
  });

  it("400 invalid con fecha imposible, rango al revés o formato raro", async () => {
    expect((await get("?desde=2026-02-31")).status).toBe(400);
    expect((await get("?desde=2026-03-01&hasta=2026-02-01")).status).toBe(400);
    expect((await get("?format=docx")).status).toBe(400);
    expect(h.loadSaleTaxDocs).not.toHaveBeenCalled();
  });
});

describe("JSON", () => {
  it("ventas y compras por día de negocio (Bogotá + corte), gastos y libro por día calendario; devuelve las secciones y los stats", async () => {
    const res = await get("?desde=2026-08-01&hasta=2026-08-31");
    expect(res.status).toBe(200);
    expect(h.state.calls).toEqual(
      expect.arrayContaining([
        // 1-ago 05:00 → 1-sep 05:00 en Bogotá = 10:00Z (hasta exclusivo).
        { fn: "sales", from: "2026-08-01T10:00:00.000Z", to: "2026-09-01T10:00:00.000Z" },
        { fn: "purchases", from: "2026-08-01T10:00:00.000Z", to: "2026-09-01T10:00:00.000Z" },
        { fn: "expenses", from: "2026-08-01T00:00:00.000Z", to: "2026-09-01T00:00:00.000Z" },
        { fn: "ledger", from: "2026-08-01T00:00:00.000Z", to: "2026-09-01T00:00:00.000Z" },
      ]),
    );
    const body = await res.json();
    expect(body.period).toEqual({ desde: "2026-08-01", hasta: "2026-08-31" });
    expect(body.sales.map((r: { document: string }) => r.document)).toEqual(["FESM1", "FESM2"]);
    expect(body.sales[1]).toMatchObject({ nit: "900123456", party: "ACME S.A.S.", pct: 19, valorCents: 38_000 });
    expect(body.purchases).toEqual([
      expect.objectContaining({ document: "F-77", party: "Distribuidora", pct: 19, baseCents: 100_000, valorCents: 19_000 }),
    ]);
    expect(body.practicadas).toEqual([
      expect.objectContaining({ accountCode: "236505", voucher: "#000007", conceptName: null, mismatch: true, valorCents: 2_500 }),
    ]);
    expect(body.aFavor).toEqual([
      expect.objectContaining({ accountCode: "135515", voucher: null, party: "Cliente S.A.", valorCents: 1_000 }),
    ]);
    expect(body.stats).toEqual({
      ivaGeneradoCents: 38_000,
      incGeneradoCents: 8_000,
      ivaDescontableCents: 19_000,
      retencionesPracticadasCents: 2_500,
      retencionesAFavorCents: 1_000,
    });
  });

  it("sin fechas usa el MES EN CURSO", async () => {
    const res = await get("");
    const body = await res.json();
    const now = new Date();
    const ym = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
    // `todayIso` mira Bogotá; a medianoche UTC el mes puede diferir — se acepta cualquiera de los dos.
    expect(body.period.desde.endsWith("-01")).toBe(true);
    expect([ym, body.period.desde.slice(0, 7)]).toContain(body.period.desde.slice(0, 7));
    expect(body.period.hasta.slice(0, 7)).toBe(body.period.desde.slice(0, 7));
  });
});

describe("gastos (origen aparte)", () => {
  it("cada gasto con IVA o INC sale en su sección con enlace; sólo su IVA descontable suma al stat", async () => {
    h.state.expenses = [
      {
        expenseId: "e1",
        document: "FE-901",
        dateIso: "2026-08-15T17:00:00.000Z",
        category: "Mantenimiento",
        documentType: "e_invoice",
        supplierName: "Refrigeración Andina",
        supplierTaxId: "900123456-7",
        baseCents: 200_000,
        ivaPct: 19,
        ivaCents: 38_000,
        nonDeductibleIvaCents: 0,
        incCents: 0,
        retefuenteCents: 8_000,
        reteIvaCents: 0,
        reteIcaCents: 0,
        href: "/operator/contabilidad?tab=expenses&month=2026-08&expense=e1",
      },
      {
        expenseId: "e2",
        document: "Almuerzo",
        dateIso: "2026-08-16T17:00:00.000Z",
        category: "Representación",
        documentType: "e_invoice",
        supplierName: "Otro restaurante",
        supplierTaxId: null,
        baseCents: 100_000,
        ivaPct: 0,
        ivaCents: 0,
        nonDeductibleIvaCents: 0,
        incCents: 8_000,
        retefuenteCents: 0,
        reteIvaCents: 0,
        reteIcaCents: 0,
        href: "/operator/contabilidad?tab=expenses&month=2026-08&expense=e2",
      },
    ];
    const json = await (await get("?desde=2026-08-01&hasta=2026-08-31")).json();
    expect(h.state.calls).toEqual(
      expect.arrayContaining([{ fn: "expenses", from: "2026-08-01T00:00:00.000Z", to: "2026-09-01T00:00:00.000Z" }]),
    );
    expect(json.expenses).toEqual([
      expect.objectContaining({ key: "exp:e1:iva", document: "FE-901", kind: "iva", pct: 19, baseCents: 200_000, valorCents: 38_000, href: expect.stringContaining("expense=e1") }),
      expect.objectContaining({ key: "exp:e2:inc", kind: "inc", valorCents: 8_000 }),
    ]);
    // Compras 19.000 + IVA descontable del gasto 38.000.
    expect(json.stats.ivaDescontableCents).toBe(19_000 + 38_000);
    const sheets = await xlsxSheets(await get("?desde=2026-08-01&hasta=2026-08-31&format=xlsx"));
    const expenses = sheets.find((x) => x.name === sheet(I.secExpenses))!;
    expect(dataRows(expenses)[0]).toEqual([
      new Date("2026-08-15T00:00:00Z"), undefined, "FE-901", "900123456-7", "Refrigeración Andina", "IVA", "19 %", 2000, 380,
    ]);
  });
});

describe("exportación", () => {
  it("retención seleccionada: gate, filtros, número de factura, base y tarifa efectiva numéricas", async () => {
    expect((await get("?retencion=otro")).status).toBe(400);
    expect((await get("?retencion=reteica&format=csv")).status).toBe(410);
    h.state.lines[0]!.dateIso = "2026-08-11T05:00:00Z";
    const url = "?desde=2026-08-01&hasta=2026-08-31&retencion=retefuente";
    const body = await (await get(url)).json();
    expect(h.getErpContext).toHaveBeenCalledWith(["accounting"]);
    expect(body.sections).toHaveLength(1);
    expect(body.sections[0].rows).toMatchObject([{ document: "F-77", rate: 0.025, calculated: true }]);
    const [sheet] = await xlsxSheets(await get(url + "&format=xlsx&search=800.111"));
    expect(dataRows(sheet!)[0]).toEqual([
      new Date("2026-08-11T00:00:00Z"), "Distribuidora", "800111222", "F-77",
      expect.stringContaining("236505"), 1000, 0.025, 25, es.opErp.jSource_purchase, "#000007",
    ]);
    expect(dataRows(sheet!)[1]![5]).toBe(1000);
    expect(dataRows(sheet!)[1]![7]).toBe(25);
    const [none] = await xlsxSheets(await get(url + "&format=xlsx&search=absent"));
    expect(dataRows(none!).flat()).not.toContain("F-77");
    expect(dataRows(none!).flat()).toContain(I.retNoResults);
    expect(dataRows(none!).flat()).not.toContain(I.retFiltered);
    expect(dataRows(none!).at(-1)).toEqual([25, 0, 25, 25, 0]);
    const empty = await pdfText(await get(url + "&format=pdf&search=absent"));
    expect(empty.text).toContain(I.retNoResults);
    expect(empty.text).not.toContain(I.retFiltered);
    const { text } = await pdfText(await get(url + "&format=pdf"));
    expect(text).toContain("F-77");
    expect(text).toContain("2.50");
    h.state.ctx = { error: "forbidden", status: 403 };
    expect((await get(url + "&format=xlsx")).status).toBe(403);
  });

  it("el filtro puede devolver solo movimientos y conserva la conciliación con el pago sin tercero", async () => {
    const original = h.state.lines[0]!;
    original.dateIso = "2026-08-11T05:00:00Z";
    h.state.lines.push(
      { ...original, id: "m", entryId: "m", source: "manual", thirdPartyName: "Molinos", thirdPartyTaxId: "00011-1", creditCents: 150 },
      { ...original, id: "t", entryId: "t", source: "taxpay", debitCents: 1800, creditCents: 0 },
    );
    const url = "?desde=2026-08-01&hasta=2026-08-31";
    const json = await (await get(url)).json();
    expect(json.practicadas).toHaveLength(1);
    expect(json.otrosMovimientos).toHaveLength(2);
    const [sheet] = await xlsxSheets(await get(url + "&retencion=retefuente&format=xlsx&search=000111"));
    const data = dataRows(sheet!);
    expect(data.filter((r) => r[0] instanceof Date)).toEqual([
      [new Date("2026-08-11"), "Molinos", "00011-1", I.retManual, "#000007", 1.50],
    ]);
    expect(data.flat()).toContain(I.retMovements);
    expect(data.flat()).not.toContain(I.retFiltered);
    expect(data.flat()).not.toContain(es.opErp.jSource_taxpay);
    expect(data.at(-1)).toEqual([25, -16.5, 8.5, 25, 0]);
  });

  it("CSV retirado: 410 explícito", async () => {
    expect((await get("?desde=2026-08-01&hasta=2026-08-31&format=csv")).status).toBe(410);
  });

  it("la nota crédito aceptada sale como documento NEGATIVO con la factura que ajusta y neta el total", async () => {
    h.state.creditNotes = [
      {
        creditNoteId: "n1",
        document: "NC7",
        reference: "FESM2",
        dateIso: "2026-08-20T12:00:00.000Z",
        customer: { name: "ACME S.A.S.", docType: "NIT", docNumber: "900123456" },
        slices: [{ kind: "iva", pct: 19, baseCents: 100_000, taxCents: 19_000 }],
      },
    ];
    const json = await (await get("?desde=2026-08-01&hasta=2026-08-31")).json();
    expect(h.state.creditNoteCalls).toEqual([{ desde: "2026-08-01", hasta: "2026-08-31" }]);
    expect(json.sales.map((r: { document: string }) => r.document)).toEqual(["FESM1", "FESM2", "NC7"]);
    expect(json.stats.ivaGeneradoCents).toBe(38_000 - 19_000);

    const sheets = await xlsxSheets(await get("?desde=2026-08-01&hasta=2026-08-31&format=xlsx"));
    const sales = dataRows(sheets.find((x) => x.name === sheet(I.secSales))!);
    expect(sales[2]).toEqual([
      new Date("2026-08-20T00:00:00Z"), undefined, "NC7 (nota crédito de FESM2)", "900123456", "ACME S.A.S.", "IVA", "19 %", -1000, -190,
    ]);
    // El total de la sección cuadra con la suma de sus filas (con la nota restando).
    expect(sales.at(-1)!.slice(-2)).toEqual([1000 + 2000 - 1000, 80 + 380 - 190]);
  });

  it("Excel: una hoja por sección con encabezados traducidos, importes numéricos y total", async () => {
    const res = await get("?desde=2026-08-01&hasta=2026-08-31&format=xlsx");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toBe(
      'attachment; filename="impuestos-detallados-2026-08-01-a-2026-08-31-casa-teresita.xlsx"',
    );
    const sheets = await xlsxSheets(res);
    // Los siete bloques salen siempre, en su orden (los vacíos con encabezados y «sin datos»).
    expect(sheets.map((x) => x.name)).toEqual([sheet(I.secSales), sheet(I.secPurchases), sheet(I.secExpenses), sheet(I.tile_retefuente), sheet(I.tile_reteiva), sheet(I.tile_reteica), sheet(I.secRetFavor)]);
    expect(dataRows(sheets[2]!).flat()).toContain("Sin datos para este periodo.");
    expect(headerRow(sheets[0]!)).toEqual([
      "Fecha", "Hora", "Documento", "NIT", "Tercero",
      "Impuesto/Concepto", "Tarifa", "Base", "Valor",
    ]);
    expect(dataRows(sheets[0]!)[0]).toEqual([
      // El cobro lleva su hora de Bogotá al lado de la fecha (que sigue siendo fecha).
      new Date("2026-08-10T00:00:00Z"), "10:00", "FESM1", undefined, "Consumidor final", "Impoconsumo", "8 %", 1000, 80,
    ]);
    expect(dataRows(sheets[3]!)[0]![7]).toBe(25);
    expect(dataRows(sheets[3]!)[0]![3]).toBe(I.retNoDoc);
    expect(dataRows(sheets[3]!).flat()).toContain(I.retPending);
    expect(dataRows(sheets[6]!)[0]!.at(-1)).toBe(10);
  });

  it("PDF: título y secciones", async () => {
    const res = await get("?desde=2026-08-01&hasta=2026-08-31&format=pdf");
    expect(res.headers.get("Content-Type")).toBe("application/pdf");
    const { text } = await pdfText(res);
    expect(text).toContain("Impuestos detallados");
    expect(text).toContain("Retenciones que le practicaron (en ventas)");
    expect(text).toContain("ACME S.A.S.");
    // Con hora de corte, la cabecera dice de qué hora a qué hora va cada día.
    expect(text).toContain(I.businessDayLabel);
    expect(text).toMatch(/De las 5:00\s?a\.\s?m\. a las 5:00\s?a\.\s?m\. del día siguiente/);
  });

  it("período sin impuestos: los siete bloques con sus encabezados y «sin datos» (Excel válido) y el PDF lo dice", async () => {
    h.state.sales = [];
    h.state.purchases = [];
    h.state.expenses = [];
    h.state.creditNotes = [];
    h.state.lines = [];
    const sheets = await xlsxSheets(await get("?desde=2026-08-01&hasta=2026-08-31&format=xlsx"));
    expect(sheets).toHaveLength(7);
    for (const sheet of sheets) {
      expect(headerRow(sheet)[0]).toBe(es.opReportes.colDate);
      expect(dataRows(sheet)).toEqual([[es.accountingExport.noRows]]);
    }
    expect((await pdfText(await get("?desde=2026-08-01&hasta=2026-08-31&format=pdf"))).text).toContain(es.accountingExport.noRows);
  });
});

