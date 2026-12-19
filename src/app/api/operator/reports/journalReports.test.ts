// Libro diario, libro mayor y notas crédito de proveedores en Excel/PDF:
// gate antes de consultar, consultas sólo del comercio de la sesión, textos
// del catálogo REAL, fechas iguales a las de la pantalla (día de calendario
// UTC del asiento: `fmtIsoDate`), reporte vacío válido y 413 contando antes
// de cargar el rango.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DailyBookEntryInput } from "@/lib/erp/reports/dailyBook";
import type { LedgerLineInput } from "@/lib/erp/reports/generalLedger";
import type { SupplierCreditReportRow } from "@/lib/erp/reports/supplierCreditReport";

const h = vi.hoisted(() => ({
  ctx: { restaurantId: "r1", country: "CO", userId: "u1" } as
    | { restaurantId: string; country: string; userId: string }
    | { error: string; status: number },
  calls: [] as string[],
  entries: [] as unknown[],
  lines: [] as unknown[],
  notes: [] as unknown[],
  lineCount: 0,
}));

vi.mock("@/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("@/lib/erp/access", () => ({
  getErpContext: vi.fn(async () => h.ctx),
  isDenied: (ctx: unknown) => typeof ctx === "object" && ctx !== null && "error" in ctx,
}));
vi.mock("next-intl/server", async () => (await import("@/test/strictIntl")).strictIntlServer());
vi.mock("@/lib/erp/reports/queries", () => ({
  loadEntriesWithLines: vi.fn(async (restaurantId: string) => {
    h.calls.push(`entries:${restaurantId}`);
    return h.entries;
  }),
  loadLedgerLines: vi.fn(async (restaurantId: string) => {
    h.calls.push(`ledger:${restaurantId}`);
    return h.lines;
  }),
  loadReportAccounts: vi.fn(async () => [
    { code: "110505", name: "Caja general", type: "activo", nature: "debito" },
    { code: "413505", name: "Restaurantes y comidas típicas", type: "ingreso", nature: "credito" },
  ]),
}));
vi.mock("@/lib/erp/reports/supplierCreditReportQueries", async () => {
  const { buildSupplierCreditReport } = await import("@/lib/erp/reports/supplierCreditReport");
  return {
    loadSupplierCreditReport: vi.fn(async (restaurantId: string) => {
      h.calls.push(`notes:${restaurantId}`);
      return buildSupplierCreditReport(h.notes as SupplierCreditReportRow[]);
    }),
  };
});
vi.mock("@/lib/db", () => ({
  db: {
    restaurant: { findUnique: async () => exportTenant },
    journalLine: {
      count: vi.fn(async (args: { where: { entry: { restaurantId: string } } }) => {
        h.calls.push(`count:${args.where.entry.restaurantId}`);
        return h.lineCount;
      }),
    },
  },
}));
vi.mock("@/lib/billing/countries", () => ({ getCurrencyForCountry: async () => "COP" }));

import { GET as dailyBookGet } from "./daily-book/route";
import { GET as generalLedgerGet } from "./general-ledger/route";
import { GET as creditNotesGet } from "./notas-credito-proveedores/route";
import { dataRows, exportTenant, headerRow, pdfText, xlsxSheets } from "@/test/exportResponse";
import { keyLikeStrings } from "@/test/strictIntl";
import es from "../../../../../messages/es.json";

const X = es.accountingExport;
const R = es.opReportes;
type Handler = (req: Request) => Promise<Response>;
const call = (handler: unknown, path: string, qs: string) =>
  (handler as Handler)(new Request(`http://localhost/api/operator/reports/${path}?${qs}`));

const day = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : v);

const ENTRIES: DailyBookEntryInput[] = [
  {
    // Asiento diario: medianoche de Bogotá (05:00Z) del 1 → día 1.
    id: "e1",
    date: "2026-11-01T05:00:00.000Z",
    voucherNumber: 7,
    source: "sale",
    memo: "Ventas del día 1 — salón",
    status: "posted",
    createdAt: "2026-11-02T10:30:00Z",
    lines: [
      { accountCode: "110505", accountName: "Caja general", debitCents: 537_300, creditCents: 0 },
      { accountCode: "413505", accountName: "Restaurantes y comidas típicas", debitCents: 0, creditCents: 537_300 },
    ],
  },
  {
    // Asiento del cierre mensual: último instante UTC del 30 → día 30.
    id: "e2",
    date: "2026-11-30T23:59:59.999Z",
    voucherNumber: null,
    source: "manual",
    memo: "Ajuste de caja",
    status: "posted",
    createdAt: "2026-12-01T10:30:00Z",
    lines: [
      { accountCode: "413505", accountName: "Restaurantes y comidas típicas", debitCents: 1_000, creditCents: 0 },
      { accountCode: "110505", accountName: "Caja general", debitCents: 0, creditCents: 1_000 },
    ],
  },
];

const LINES: LedgerLineInput[] = [
  { id: "l1", entryId: "e1", date: "2026-11-01T05:00:00.000Z", voucherNumber: 7, source: "sale", memo: "Ventas del día 1", createdAt: "2026-11-02T10:30:00Z", accountCode: "110505", debitCents: 537_300, creditCents: 0 },
  { id: "l2", entryId: "e2", date: "2026-11-30T23:59:59.999Z", voucherNumber: null, source: "manual", memo: "Ajuste", createdAt: "2026-12-01T10:30:00Z", accountCode: "110505", debitCents: 0, creditCents: 1_000 },
];

const NOTES: SupplierCreditReportRow[] = [
  { id: "n1", number: "NC-18", date: "2026-11-01", kind: "agreement", agreement: "Rapel anual", supplierId: "s1", supplierName: "Lácteos del Valle S.A.S.", supplierTaxId: "0900123456", totalCents: 1_190_000, baseCents: 1_000_000, ivaCents: 190_000, incCents: 0 },
  { id: "n2", number: "NC-19", date: "2026-11-30", kind: "return", agreement: null, supplierId: "s1", supplierName: "Lácteos del Valle S.A.S.", supplierTaxId: "0900123456", totalCents: 238_000, baseCents: 200_000, ivaCents: 38_000, incCents: 0 },
];

beforeEach(() => {
  h.ctx = { restaurantId: "r1", country: "CO", userId: "u1" };
  h.calls = [];
  h.entries = ENTRIES;
  h.lines = LINES;
  h.notes = NOTES;
  h.lineCount = 4;
});

const ROUTES = [
  { name: "libro diario", handler: dailyBookGet, path: "daily-book", qs: "desde=2026-11-01&hasta=2026-11-30" },
  { name: "libro mayor", handler: generalLedgerGet, path: "general-ledger", qs: "desde=2026-11-01&hasta=2026-11-30" },
  { name: "notas crédito de proveedores", handler: creditNotesGet, path: "notas-credito-proveedores", qs: "desde=2026-11-01&hasta=2026-11-30" },
];

describe.each(ROUTES)("exportación del $name", ({ handler, path, qs }) => {
  it("sin sesión (401) o sin el módulo (403): corta antes de consultar", async () => {
    h.ctx = { error: "unauthorized", status: 401 };
    expect((await call(handler, path, `${qs}&format=xlsx`)).status).toBe(401);
    h.ctx = { error: "module_disabled", status: 403 };
    expect((await call(handler, path, `${qs}&format=pdf`)).status).toBe(403);
    expect(h.calls).toEqual([]);
  });

  it("CSV retirado → 410 sin consultar", async () => {
    const res = await call(handler, path, `${qs}&format=csv`);
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ error: "csv_removed", formats: ["xlsx", "pdf"] });
    expect(h.calls).toEqual([]);
  });

  it("consulta sólo el comercio de la sesión; textos del catálogo sin claves sueltas", async () => {
    const xlsx = await call(handler, path, `${qs}&format=xlsx&restaurantId=otro`);
    expect(xlsx.status).toBe(200);
    expect(h.calls.length).toBeGreaterThan(0);
    expect(h.calls.every((c) => c.endsWith(":r1"))).toBe(true);
    const sheets = await xlsxSheets(xlsx);
    expect(keyLikeStrings(sheets.flatMap((s) => [s.name, ...s.rows.flat().map((v) => String(v ?? ""))]).join(" "))).toEqual([]);
    const { text } = await pdfText(await call(handler, path, `${qs}&format=pdf`));
    expect(text).toContain("CASA TERESITA");
    expect(keyLikeStrings(text)).toEqual([]);
  });

  it("sin datos: Excel válido (≥ 1 hoja) con encabezados y «sin datos»; PDF que lo dice", async () => {
    h.entries = [];
    h.lines = [];
    h.notes = [];
    const sheets = await xlsxSheets(await call(handler, path, `${qs}&format=xlsx`));
    expect(sheets.length).toBeGreaterThan(0);
    expect(headerRow(sheets[0]!).filter(Boolean).length).toBeGreaterThan(0);
    expect(dataRows(sheets[0]!).flat()).toContain(X.noRows);
    expect((await pdfText(await call(handler, path, `${qs}&format=pdf`))).text).toContain(X.noRows);
  });
});

describe("fechas y contenido iguales a la pantalla", () => {
  it("libro diario: el día del asiento (calendario UTC) en los bordes del mes; «sin numerar»; total", async () => {
    const [sheet] = await xlsxSheets(await call(dailyBookGet, "daily-book", "desde=2026-11-01&hasta=2026-11-30&format=xlsx"));
    const rows = dataRows(sheet!);
    expect(rows.filter((r) => r[0] instanceof Date).map((r) => day(r[0]))).toEqual(["2026-11-01", "2026-11-01", "2026-11-01", "2026-11-30", "2026-11-30", "2026-11-30"]);
    expect(rows.some((r) => r[1] === R.unnumbered)).toBe(true);
    expect(rows.at(-1)!.slice(-2)).toEqual([5_383, 5_383]);
  });

  it("libro mayor: movimientos con su día de calendario y saldo corrido", async () => {
    const [sheet] = await xlsxSheets(await call(generalLedgerGet, "general-ledger", "desde=2026-11-01&hasta=2026-11-30&format=xlsx"));
    const rows = dataRows(sheet!);
    expect(rows.filter((r) => r[1] instanceof Date).map((r) => day(r[1]))).toEqual(["2026-11-01", "2026-11-30"]);
    expect(rows.find((r) => day(r[1]) === "2026-11-30")!.at(-1)).toBe(5_363);
  });

  it("notas crédito: fecha de la nota tal cual, mes como en pantalla («nov 2026») y NIT con su cero", async () => {
    const sheets = await xlsxSheets(await call(creditNotesGet, "notas-credito-proveedores", "desde=2026-11-01&hasta=2026-11-30&format=xlsx"));
    const notes = dataRows(sheets.at(-1)!);
    expect(notes.map((r) => day(r[0]))).toEqual(["2026-11-01", "2026-11-30"]);
    expect(notes[0]![3]).toBe("0900123456");
    const months = dataRows(sheets[1]!);
    expect(String(months[0]![0])).toMatch(/^nov\.?( de)? 2026$/);
  });

  it("libro diario detallado y mayor: con más líneas que el límite → 413 contando antes de cargar", async () => {
    h.lineCount = 6_001;
    for (const [handler, path] of [[dailyBookGet, "daily-book"], [generalLedgerGet, "general-ledger"]] as const) {
      h.calls = [];
      const res = await call(handler, path, "desde=2026-01-01&hasta=2026-12-31&format=pdf");
      expect(res.status).toBe(413);
      expect(await res.json()).toMatchObject({ error: "too_large", limit: 6_000, rows: 6_001 });
      expect(h.calls).toEqual(["count:r1"]);
    }
  });
});
