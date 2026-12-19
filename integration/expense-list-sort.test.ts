// Lista de gastos ordenada por columna, contra PostgreSQL real: URL con
// basura (B1), texto con tildes en el idioma activo (I4) y Excel en el mismo
// orden que la lista (I3).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { db } from "../src/lib/db";
import { GET as listExpenses } from "../src/app/api/operator/expenses/route";
import { GET as exportBook } from "../src/app/api/operator/accounting/export/route";
import { dataRows, xlsxSheets } from "../src/test/exportResponse";

const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["127.0.0.1", "localhost"].includes(url.hostname) || !/^\/mesapay_.*(?:validation|test)$/.test(url.pathname)) {
  throw new Error("Isolated local database required");
}

const scope = vi.hoisted(() => ({ restaurantId: "" }));
vi.mock("../src/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("../src/auth", () => ({ auth: async () => ({ user: { role: "operator" } }) }));
vi.mock("../src/lib/erp/access", () => ({
  getErpContext: async () => ({ restaurantId: scope.restaurantId, country: "CO", userId: null }),
  isDenied: () => false,
}));
vi.mock("../src/lib/erp/expenseNumber", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/erp/expenseNumber")>()),
  ensureExpenseNumbers: async () => {},
}));
vi.mock("next-intl/server", () => {
  const messages = JSON.parse(readFileSync("messages/es.json", "utf8")) as Record<string, Record<string, string>>;
  return {
    getLocale: async () => "es",
    getTranslations: async (ns: string) => {
      const m = messages[ns] ?? {};
      const fn = (key: string, values?: Record<string, unknown>) =>
        (m[key] ?? key).replace(/\{(\w+)\}/g, (_, k: string) => String(values?.[k] ?? ""));
      return Object.assign(fn, { has: (key: string) => key in m });
    },
  };
});

let restaurantId = "";

type ListJson = { expenses: { id: string; category: string; supplier: { name: string } | null }[]; page: number; pageCount: number };

async function list(q: string): Promise<ListJson> {
  const res = await listExpenses(new Request(`http://localhost/api/operator/expenses?${q}`));
  expect(res.status).toBe(200);
  return (await res.json()) as ListJson;
}

beforeAll(async () => {
  const tenant = await db.restaurant.create({
    data: { name: "Orden gastos", slug: `sort-exp-${randomUUID()}`, enabledModules: ["accounting"], businessDayCutoffHour: 0 },
  });
  restaurantId = scope.restaurantId = tenant.id;
  const sup = async (name: string) => (await db.supplier.create({ data: { restaurantId, name } })).id;
  const optica = await sup("Óptica del Norte");
  const obras = await sup("obras Civiles SAS");
  const zeta = await sup("Zeta Distribuciones");
  const rows: Array<[number, string, string, string | null, number]> = [
    // número, fecha, categoría, proveedor, total (pesos)
    [1, "2026-10-01", "Arriendo local", optica, 85_000],
    [2, "2026-10-02", "Energía eléctrica", obras, 45_000],
    [3, "2026-10-03", "Mantenimiento cocina", zeta, 45_000],
    [4, "2026-10-04", "Útiles de aseo", null, 12_500],
    [5, "2026-10-05", "Publicidad", obras, 45_000],
  ];
  await db.expense.createMany({
    data: rows.map(([number, date, category, supplierId, pesos]) => ({
      restaurantId,
      recurring: false,
      number,
      date: new Date(`${date}T12:00:00Z`),
      category,
      supplierId,
      amountCents: pesos * 100,
      payableCents: pesos * 100,
      paidCents: pesos * 100,
    })),
  });
});

afterAll(async () => {
  if (restaurantId) await db.restaurant.delete({ where: { id: restaurantId } });
  await db.$disconnect();
});

describe("GET /api/operator/expenses con orden", () => {
  it("B1: `dir` inválido o vacío y `sort` desconocido → 200, nunca error", async () => {
    const def = await list("fechas=todas");
    for (const qs of ["sort=date&dir=invalid", "sort=total&dir=UP", "sort=supplier&dir=", "sort=nope&dir=desc", "sort=&dir="]) {
      const r = await list(`fechas=todas&${qs}`);
      expect(r.expenses).toHaveLength(5);
      if (qs.startsWith("sort=nope") || qs.startsWith("sort=&")) {
        expect(r.expenses.map((e) => e.id)).toEqual(def.expenses.map((e) => e.id));
      }
    }
  });

  it("fecha asc/desc y por defecto la más reciente primero", async () => {
    expect((await list("fechas=todas&sort=date&dir=asc")).expenses.map((e) => e.category)[0]).toBe("Arriendo local");
    expect((await list("fechas=todas&sort=date&dir=desc")).expenses.map((e) => e.category)[0]).toBe("Publicidad");
    expect((await list("fechas=todas")).expenses.map((e) => e.category)[0]).toBe("Publicidad");
  });

  it("I4: proveedor con tildes en español; sin proveedor al final", async () => {
    const r = await list("fechas=todas&sort=supplier&dir=asc");
    expect(r.expenses.map((e) => e.supplier?.name ?? null)).toEqual([
      "obras Civiles SAS",
      "obras Civiles SAS",
      "Óptica del Norte",
      "Zeta Distribuciones",
      null,
    ]);
  });

  it("I3: el Excel de gastos sale en el mismo orden que la lista", async () => {
    const shown = (await list("fechas=todas&sort=total&dir=desc")).expenses.map((e) => e.category);
    const res = await exportBook(
      new Request("http://localhost/api/operator/accounting/export?book=expenses&fechas=todas&sort=total&dir=desc&format=xlsx"),
    );
    expect(res.status).toBe(200);
    const [sheet] = await xlsxSheets(res);
    // Columna «Categoría» (la 3.ª) de las filas de datos, sin la de total.
    const exported = dataRows(sheet!).map((r) => r[2]).filter((c) => typeof c === "string" && c !== "");
    expect(exported.slice(0, shown.length)).toEqual(shown);
  });
});
