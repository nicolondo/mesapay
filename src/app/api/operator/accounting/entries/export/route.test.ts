// GET /accounting/entries/export: «comprobantes detallados» en Excel o PDF
// con los filtros de la lista, sólo del comercio de la sesión; el CSV
// retirado responde 410 y un rango enorme 413 (nunca un archivo recortado).
import { beforeEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({
  findMany: vi.fn(),
  ctx: { restaurantId: "r1", country: "CO", userId: "user-1" } as
    | { restaurantId: string; country: string; userId: string }
    | { error: string; status: number },
}));
vi.mock("@/lib/secureApi", () => ({ secureApi: (h: unknown) => h }));
vi.mock("@/lib/erp/access", () => ({
  getErpContext: async () => m.ctx,
  isDenied: (ctx: unknown) => typeof ctx === "object" && ctx !== null && "error" in ctx,
}));
vi.mock("next-intl/server", async () => (await import("@/test/strictIntl")).strictIntlServer());
vi.mock("@/lib/db", () => ({
  db: {
    journalEntry: { findMany: m.findMany },
    ledgerAccount: {
      findMany: async () => [
        { code: "110505", name: "Caja general" },
        { code: "413505", name: "Ingresos; restaurante" },
      ],
    },
    restaurant: { findUnique: async () => exportTenant },
  },
}));
vi.mock("@/lib/billing/countries", () => ({ getCurrencyForCountry: async () => "COP" }));
import { GET } from "./route";
import { dataRows, exportTenant, headerRow, pdfText, xlsxSheets } from "@/test/exportResponse";
import { keyLikeStrings } from "@/test/strictIntl";
import es from "../../../../../../../messages/es.json";

const C = es.opComprobantes;

const get = (qs: string) =>
  (GET as unknown as (r: Request) => Promise<Response>)(new Request(`http://localhost/api/operator/accounting/entries/export${qs}`));

const ENTRIES = [
  {
    id: "e1",
    date: new Date("2026-09-10T12:00:00Z"),
    createdAt: new Date("2026-09-10T12:00:00Z"),
    voucherNumber: 7,
    source: "manual",
    memo: "=SUMA(A1)",
    thirdPartyName: "-Proveedor raro",
    thirdPartyTaxId: "900123456",
    lines: [
      { accountCode: "110505", debitCents: 123456, creditCents: 0, costCenter: { name: "Sede norte" } },
      { accountCode: "413505", debitCents: 0, creditCents: 123456, costCenter: null },
    ],
  },
  {
    id: "e2",
    date: new Date("2026-09-30T23:59:59.999Z"),
    createdAt: new Date("2026-09-30T23:59:59.999Z"),
    voucherNumber: null,
    source: "sale",
    memo: "Ventas del mes",
    thirdPartyName: null,
    thirdPartyTaxId: null,
    lines: [{ accountCode: "110505", debitCents: 50, creditCents: 0, costCenter: null }],
  },
];

beforeEach(() => {
  vi.resetAllMocks();
  m.ctx = { restaurantId: "r1", country: "CO", userId: "user-1" };
  m.findMany.mockResolvedValue(ENTRIES);
});

describe("GET /accounting/entries/export", () => {
  it("sin sesión o sin el módulo: el error del gate y no se consulta nada", async () => {
    m.ctx = { error: "unauthorized", status: 401 };
    expect((await get("?desde=2026-09-01&hasta=2026-09-30&format=xlsx")).status).toBe(401);
    m.ctx = { error: "module_disabled", status: 403 };
    expect((await get("?desde=2026-09-01&hasta=2026-09-30&format=pdf")).status).toBe(403);
    expect(m.findMany).not.toHaveBeenCalled();
  });

  it("el CSV retirado (o sin formato) responde 410 con los formatos vigentes, no un 500", async () => {
    for (const qs of ["?desde=2026-09-01&hasta=2026-09-30&format=csv", "?desde=2026-09-01&hasta=2026-09-30"]) {
      const res = await get(qs);
      expect(res.status).toBe(410);
      expect(await res.json()).toEqual({ error: "csv_removed", formats: ["xlsx", "pdf"] });
    }
  });

  it("exige un rango de fechas válido", async () => {
    expect((await get("?format=xlsx")).status).toBe(400);
    expect((await get("?desde=2026-09-30&hasta=2026-09-01&format=xlsx")).status).toBe(400);
  });

  it("Excel: una fila por línea con importes numéricos, subtotal por comprobante y total", async () => {
    const res = await get("?desde=2026-09-01&hasta=2026-09-30&format=xlsx");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe(
      'attachment; filename="comprobantes-2026-09-01-a-2026-09-30-casa-teresita.xlsx"',
    );
    const [sheet] = await xlsxSheets(res);
    expect(headerRow(sheet!)).toEqual([
      C.csvDate, C.csvVoucher, C.csvSource, C.csvMemo, C.csvThirdParty, C.csvTaxId,
      C.csvAccount, C.csvAccountName, C.csvCostCenter, C.csvDebit, C.csvCredit,
    ]);
    const rows = dataRows(sheet!);
    // Texto que Excel tomaría como fórmula va con «'» delante; importes en pesos, numéricos.
    expect(rows[0]!.slice(1)).toEqual(["#000007", C.jSource_manual, "'=SUMA(A1)", "'-Proveedor raro", "900123456", "110505", "Caja general", "Sede norte", 1234.56, 0]);
    expect(rows[0]![0]).toBeInstanceOf(Date);
    expect(rows[1]![7]).toBe("Ingresos; restaurante");
    // Sin número → «sin numerar»; origen automático → etiqueta de opErp.
    expect(rows.find((r) => r[1] === es.opReportes.unnumbered)?.[2]).toBe(es.opErp.jSource_sale);
    expect(rows.at(-1)!.slice(-2)).toEqual([1235.06, 1234.56]);
    // El rango llega al where con `hasta` inclusivo, y sólo del comercio de la sesión.
    const where = m.findMany.mock.calls[0]![0].where;
    expect(where.restaurantId).toBe("r1");
    expect(where.date).toEqual({ gte: new Date("2026-09-01T00:00:00Z"), lt: new Date("2026-10-01T00:00:00Z") });
  });

  it("la búsqueda de la lista llega al where y se ve en la cabecera del PDF", async () => {
    const res = await get("?desde=2026-09-01&hasta=2026-09-30&q=arriendo&format=pdf");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    const where = JSON.stringify(m.findMany.mock.calls[0]![0].where);
    expect(where).toContain("arriendo");
    const { text } = await pdfText(res);
    expect(text).toContain("arriendo");
    expect(text).toContain("CASA TERESITA");
    expect(text).toContain(C.title);
    expect(keyLikeStrings(text)).toEqual([]);
  });

  it("sin comprobantes en el rango: Excel válido con encabezados y «sin datos»; PDF que lo dice", async () => {
    m.findMany.mockResolvedValue([]);
    const [sheet] = await xlsxSheets(await get("?desde=2026-09-01&hasta=2026-09-30&format=xlsx"));
    expect(headerRow(sheet!)[0]).toBe(C.csvDate);
    expect(dataRows(sheet!).flat()).toContain(es.accountingExport.noRows);
    expect((await pdfText(await get("?desde=2026-09-01&hasta=2026-09-30&format=pdf"))).text).toContain(es.accountingExport.noRows);
  });

  it("más comprobantes que el tope → 413 (no un archivo recortado)", async () => {
    m.findMany.mockResolvedValue(Array.from({ length: 5001 }, (_, i) => ({ ...ENTRIES[1]!, id: `e${i}` })));
    const res = await get("?desde=2026-01-01&hasta=2026-12-31&format=xlsx");
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: "too_large", limit: 5000 });
  });
});
