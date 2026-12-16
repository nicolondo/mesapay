import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TrialBalanceDbRow } from "@/lib/erp/reports/trialBalance";

/**
 * `GET /api/operator/reports/trial-balance` — lo que hay que blindar:
 *   1. el gate (`getErpContext`) corta antes de consultar;
 *   2. la query se valida (fechas reales, rango al derecho, nivel 1/2/4/6);
 *   3. el JSON trae la jerarquía, los totales y el cuadre;
 *   4. `format=xlsx|pdf` descarga la jerarquía con importes numéricos, los
 *      filtros y la fila de total; `format=csv` responde 410 (retirado).
 *
 * La capa de consultas está mockeada: aquí se prueba la ruta, no Prisma.
 */
const h = vi.hoisted(() => {
  const state = {
    ctx: { restaurantId: "r1", country: "CO", userId: "u1" } as
      | { restaurantId: string; country: string; userId: string }
      | { error: string; status: number },
    rows: [] as TrialBalanceDbRow[],
    accounts: [] as { code: string; name: string; type: string; nature: string; postable: boolean; active: boolean }[],
    calls: [] as { restaurantId: string; from: string; to: string }[],
  };
  return {
    state,
    getErpContext: vi.fn(async () => state.ctx),
    loadTrialBalanceRows: vi.fn(async (restaurantId: string, from: Date, to: Date) => {
      state.calls.push({ restaurantId, from: from.toISOString(), to: to.toISOString() });
      return state.rows;
    }),
    loadReportAccounts: vi.fn(async () => state.accounts),
  };
});

vi.mock("@/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("@/lib/erp/access", () => ({
  getErpContext: h.getErpContext,
  isDenied: (ctx: unknown) => typeof ctx === "object" && ctx !== null && "error" in ctx,
}));
vi.mock("@/lib/erp/reports/queries", () => ({
  loadTrialBalanceRows: h.loadTrialBalanceRows,
  loadReportAccounts: h.loadReportAccounts,
}));
// Catálogo REAL: una clave que no exista en messages/es.json hace fallar la prueba.
vi.mock("next-intl/server", async () => (await import("@/test/strictIntl")).strictIntlServer());
vi.mock("@/lib/db", () => ({ db: { restaurant: { findUnique: async () => exportTenant } } }));
vi.mock("@/lib/billing/countries", () => ({ getCurrencyForCountry: async () => "COP" }));

import { GET } from "./route";
import { dataRows, exportTenant, headerRow, pdfText, xlsxSheets } from "@/test/exportResponse";

function get(query: string): Promise<Response> {
  const req = new Request(`http://localhost/api/operator/reports/trial-balance${query}`);
  return (GET as unknown as (r: Request) => Promise<Response>)(req);
}

beforeEach(() => {
  h.state.ctx = { restaurantId: "r1", country: "CO", userId: "u1" };
  h.state.calls = [];
  h.state.accounts = [
    { code: "1", name: "Activo", type: "activo", nature: "debito", postable: false, active: true },
    { code: "11", name: "Efectivo", type: "activo", nature: "debito", postable: false, active: true },
    { code: "1105", name: "Caja", type: "activo", nature: "debito", postable: false, active: true },
    { code: "110505", name: "Caja general", type: "activo", nature: "debito", postable: true, active: true },
    { code: "4", name: "Ingresos", type: "ingreso", nature: "credito", postable: false, active: true },
    { code: "41", name: "Operacionales", type: "ingreso", nature: "credito", postable: false, active: true },
    { code: "4135", name: "Comercio", type: "ingreso", nature: "credito", postable: false, active: true },
    { code: "413505", name: "Ventas", type: "ingreso", nature: "credito", postable: true, active: true },
  ];
  h.state.rows = [
    { accountCode: "110505", initialCents: 1000, debitCents: 500, creditCents: 0, finalCents: 1500 },
    { accountCode: "413505", initialCents: -1000, debitCents: 0, creditCents: 500, finalCents: -1500 },
  ];
});

describe("gate y validación", () => {
  it("responde el error del gate sin consultar", async () => {
    h.state.ctx = { error: "module_disabled", status: 403 };
    const res = await get("?desde=2026-01-01&hasta=2026-01-31");
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "module_disabled" });
    expect(h.loadTrialBalanceRows).not.toHaveBeenCalled();
  });

  it("400 invalid con fecha imposible, rango al revés o nivel raro", async () => {
    expect((await get("?desde=2026-02-31")).status).toBe(400);
    expect((await get("?desde=2026-03-01&hasta=2026-02-01")).status).toBe(400);
    expect((await get("?nivel=3")).status).toBe(400);
    expect((await get("?cta1=abc")).status).toBe(400);
    expect((await get("?format=docx")).status).toBe(400);
    expect(h.loadTrialBalanceRows).not.toHaveBeenCalled();
  });
});

describe("JSON", () => {
  it("consulta con límites UTC (hasta exclusivo) y devuelve jerarquía, totales y cuadre", async () => {
    const res = await get("?desde=2026-08-01&hasta=2026-08-31&nivel=6");
    expect(res.status).toBe(200);
    expect(h.state.calls).toEqual([
      { restaurantId: "r1", from: "2026-08-01T00:00:00.000Z", to: "2026-09-01T00:00:00.000Z" },
    ]);
    const body = await res.json();
    expect(body.period).toEqual({ desde: "2026-08-01", hasta: "2026-08-31" });
    expect(body.level).toBe(6);
    expect(body.rows.map((r: { code: string; depth: number }) => `${r.depth}:${r.code}`)).toEqual([
      "0:1", "1:11", "2:1105", "3:110505", "0:4", "1:41", "2:4135", "3:413505",
    ]);
    expect(body.rows[0]).toMatchObject({ name: "Activo", initialCents: 1000, debitCents: 500, finalCents: 1500 });
    expect(body.totals).toEqual({ initialCents: 0, debitCents: 500, creditCents: 500, finalCents: 0 });
    expect(body.balanced).toBe(true);
    expect(body.filtered).toBe(false);
  });

  it("sin fechas usa 1 de enero → hoy; el nivel por defecto es 6", async () => {
    const res = await get("");
    const body = await res.json();
    const year = new Date().getUTCFullYear();
    expect(body.period.desde).toBe(`${year}-01-01`);
    expect(body.level).toBe(6);
  });

  it("filtro de cuentas: filas del prefijo, filtered=true, cuadre de todo el libro", async () => {
    const res = await get("?desde=2026-08-01&hasta=2026-08-31&cta1=11&cta2=11&nivel=4");
    const body = await res.json();
    expect(body.rows.map((r: { code: string }) => r.code)).toEqual(["1", "11", "1105"]);
    expect(body.totals.debitCents).toBe(500);
    expect(body.totals.creditCents).toBe(0);
    expect(body.filtered).toBe(true);
    expect(body.balanced).toBe(true);
  });
});

describe("exportación", () => {
  it("CSV retirado: 410 explícito, sin consultar de más", async () => {
    const res = await get("?desde=2026-08-01&hasta=2026-08-31&format=csv");
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ error: "csv_removed", formats: ["xlsx", "pdf"] });
  });

  it("Excel: jerarquía con importes numéricos, filtros en la cabecera y fila de total", async () => {
    const res = await get("?desde=2026-08-01&hasta=2026-08-31&nivel=2&format=xlsx");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(res.headers.get("Content-Disposition")).toBe(
      'attachment; filename="balance-prueba-2026-08-01-a-2026-08-31-casa-teresita.xlsx"',
    );
    const [sheet] = await xlsxSheets(res);
    expect(sheet!.rows[0]![0]).toBe("Casa Teresita");
    expect(sheet!.rows.some((r) => String(r[0]).includes("Nivel PUC: Grupo"))).toBe(true);
    expect(headerRow(sheet!)).toEqual(["Código", "Cuenta", "Saldo anterior", "Débitos", "Créditos", "Nuevo saldo"]);
    const rows = dataRows(sheet!);
    expect(rows[0]).toEqual(["1", "Activo", 10, 5, 0, 15]);
    expect(rows.at(-1)).toEqual([undefined, "Total", 0, 5, 5, 0]);
  });

  it("PDF: título, filtro de cuentas como «totales del filtro» y total", async () => {
    const res = await get("?desde=2026-08-01&hasta=2026-08-31&cta1=4&format=pdf");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/pdf");
    const { text } = await pdfText(res);
    expect(text).toContain("Balance de prueba");
    expect(text).toContain("Cuenta desde: 4");
    expect(text).toContain("Totales del filtro aplicado");
    expect(text).toContain("Ingresos");
  });
});

describe("sin datos", () => {
  it("Excel válido (≥ 1 hoja) con encabezados y «sin datos», sin totales en cero; el PDF lo dice", async () => {
    h.state.rows = [];
    const sheets = await xlsxSheets(await get("?desde=2026-08-01&hasta=2026-08-31&format=xlsx"));
    expect(sheets.length).toBeGreaterThan(0);
    for (const sheet of sheets) {
      expect(headerRow(sheet).filter(Boolean).length).toBeGreaterThan(0);
      expect(dataRows(sheet)).toEqual([["Sin datos para este periodo."]]);
    }
    expect((await pdfText(await get("?desde=2026-08-01&hasta=2026-08-31&format=pdf"))).text).toContain("Sin datos para este periodo.");
  });
});
