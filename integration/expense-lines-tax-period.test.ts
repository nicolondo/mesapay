import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { POST as createExpense } from "../src/app/api/operator/expenses/route";
import { GET as taxesDetailRoute } from "../src/app/api/operator/reports/taxes-detail/route";
import { loadTaxesDetailReport } from "../src/lib/erp/reports/taxesReport";
import { ensureChartOfAccounts } from "../src/lib/erp/ledger";
import { dataRows, xlsxSheets } from "../src/test/exportResponse";

/**
 * Las dos ramas juntas: el período de Impuestos por día de negocio de Bogotá
 * (`taxPeriodRanges`, PR #706) y el reparto del IVA de un gasto por tarifa de
 * sus ítems. Comercio con hora de corte 5. Un gasto es una FECHA: va por su
 * día calendario (el del motor), no por el día de negocio. Gasto A de dos
 * tarifas el ÚLTIMO día de octubre y gasto B de dos tarifas el día 1 de
 * noviembre (guardado a la medianoche UTC, el borde más fino): cada uno cae
 * en su mes, con sus dos filas por tarifa en «Impuestos detallados» y en su
 * Excel (con la columna «Hora» vacía: no es un instante).
 */
const scope = vi.hoisted(() => ({ restaurantId: "" }));
vi.mock("../src/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("../src/auth", () => ({ auth: async () => ({ user: { role: "operator" } }) }));
vi.mock("../src/lib/erp/access", () => ({
  getErpContext: async () => ({ restaurantId: scope.restaurantId, country: "CO", userId: null }),
  isDenied: () => false,
}));
vi.mock("next-intl/server", async () => (await import("../src/test/strictIntl")).strictIntlServer());
const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(database.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(database.pathname)) {
  throw new Error("Isolated local database required");
}

let rid = "";
const ids: Record<"a" | "b", string> = { a: "", b: "" };

async function post(body: unknown) {
  const res = await createExpense(new Request("http://localhost/api/operator/expenses", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }));
  const out = (await res.json()) as { expense: { id: string } };
  expect(res.status).toBe(201);
  return out.expense.id;
}

const twoRates = (supplierId: string, date: string, doc: string) => ({
  category: "Mantenimiento", date, supplierId, documentType: "e_invoice", documentNumber: doc,
  lines: [
    { description: "Repuesto", subtotalCents: 60_000_000, ivaPct: 19, accountCode: "514505" },
    { description: "Volantes", subtotalCents: 30_000_000, ivaPct: 5, accountCode: "529505" },
  ],
});

beforeAll(async () => {
  const t = await db.restaurant.create({
    data: { name: "Ítems en el borde del mes", slug: `items-borde-${randomUUID()}`, enabledModules: ["accounting"], purchaseIvaDeductible: true, businessDayCutoffHour: 5 },
  });
  rid = scope.restaurantId = t.id;
  await ensureChartOfAccounts(rid);
  const s = (await db.supplier.create({ data: { restaurantId: rid, name: "Proveedor del borde", taxId: "900123456-8" } })).id;
  // A: el último día de octubre (mediodía de Bogotá, como lo guarda el formulario).
  ids.a = await post(twoRates(s, "2026-10-31T17:00:00.000Z", "FE-OCT"));
  // B: el 1 de noviembre a la medianoche UTC (19:00 del 31 en Bogotá): es una FECHA → noviembre.
  ids.b = await post(twoRates(s, "2026-11-01T00:00:00.000Z", "FE-NOV"));
});

afterAll(async () => {
  await db.journalEntry.deleteMany({ where: { restaurantId: rid } });
  await db.restaurant.deleteMany({ where: { id: rid } });
  await db.$disconnect();
});

const rowsOf = (detail: Awaited<ReturnType<typeof loadTaxesDetailReport>>, doc: string) =>
  detail.expenses.filter((r) => r.document.includes(doc)).map((r) => [r.pct, r.baseCents, r.valorCents]);

describe("período de Bogotá + IVA de un gasto por tarifa de sus ítems", () => {
  it("cada gasto en su mes, con una fila por tarifa y la base de sus ítems", async () => {
    const oct = await loadTaxesDetailReport(rid, { desde: "2026-10-01", hasta: "2026-10-31" } as never);
    const nov = await loadTaxesDetailReport(rid, { desde: "2026-11-01", hasta: "2026-11-30" } as never);
    expect(rowsOf(oct, "FE-OCT")).toEqual(expect.arrayContaining([[19, 60_000_000, 11_400_000], [5, 30_000_000, 1_500_000]]));
    expect(rowsOf(oct, "FE-OCT")).toHaveLength(2);
    expect(rowsOf(oct, "FE-NOV")).toEqual([]);
    expect(rowsOf(nov, "FE-NOV")).toEqual(expect.arrayContaining([[19, 60_000_000, 11_400_000], [5, 30_000_000, 1_500_000]]));
    expect(rowsOf(nov, "FE-NOV")).toHaveLength(2);
    expect(rowsOf(nov, "FE-OCT")).toEqual([]);
  });

  it("el Excel de «Impuestos detallados» lleva las dos filas por tarifa del gasto del borde, con su fecha y la hora vacía", async () => {
    const res = await taxesDetailRoute(new Request("http://localhost/api/operator/reports/taxes-detail?desde=2026-10-01&hasta=2026-10-31&format=xlsx"));
    expect(res.status).toBe(200);
    const sheets = await xlsxSheets(res);
    const all = sheets.flatMap((sh) => dataRows(sh));
    const rows = all.filter((r) => r.some((c) => typeof c === "string" && c.includes("FE-OCT")));
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      const day = r.find((c) => c instanceof Date) as Date;
      expect(day.toISOString().slice(0, 10)).toBe("2026-10-31");
      // Columna «Hora» (junto a la fecha) vacía: un gasto es una fecha, no un instante.
      expect(r[1] ?? "").toBe("");
    }
    const numbers = rows.map((r) => r.filter((c) => typeof c === "number"));
    expect(numbers).toEqual(expect.arrayContaining([[600_000, 114_000], [300_000, 15_000]]));
    // Ninguna fila del gasto de noviembre en el Excel de octubre.
    expect(all.some((r) => r.some((c) => typeof c === "string" && c.includes("FE-NOV")))).toBe(false);
  });
});
