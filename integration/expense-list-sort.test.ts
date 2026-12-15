import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { GET as listExpenses } from "../src/app/api/operator/expenses/route";

const scope = vi.hoisted(() => ({ restaurantId: "" }));
vi.mock("../src/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("../src/auth", () => ({ auth: async () => ({ user: { role: "operator" } }) }));
vi.mock("../src/lib/erp/access", () => ({
  getErpContext: async () => ({ restaurantId: scope.restaurantId, country: "CO", userId: null }),
  isDenied: () => false,
}));
vi.mock("../src/lib/erp/expenseNumber", () => ({
  ensureExpenseNumbers: async () => {},
}));

const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (
  !["localhost", "127.0.0.1"].includes(database.hostname) ||
  database.pathname !== "/mesapay_contaborden_validation"
) {
  throw new Error("DATABASE_URL must be mesapay_contaborden_validation on localhost");
}

let restaurantId = "";
let supplierA = "";
let supplierB = "";

async function list(q: string) {
  const res = await listExpenses(new Request(`http://localhost/api/operator/expenses?${q}`));
  expect(res.status).toBe(200);
  return (await res.json()) as { expenses: { id: string; category: string }[]; page: number; pageCount: number };
}

beforeAll(async () => {
  const tenant = await db.restaurant.create({
    data: {
      name: "Sort gastos",
      slug: `sort-exp-${randomUUID()}`,
      enabledModules: ["accounting"],
      businessDayCutoffHour: 0,
    },
  });
  restaurantId = scope.restaurantId = tenant.id;
  supplierA = (await db.supplier.create({ data: { restaurantId, name: "Proveedor Alfa" } })).id;
  supplierB = (await db.supplier.create({ data: { restaurantId, name: "Proveedor Beta" } })).id;
  const base = { restaurantId, recurring: false, amountCents: 10_000, payableCents: 10_000, paidCents: 10_000 };
  await db.expense.createMany({
    data: [
      { ...base, number: 3, date: new Date("2026-10-03"), category: "C", supplierId: supplierB },
      { ...base, number: 1, date: new Date("2026-10-01"), category: "A", supplierId: supplierA },
      { ...base, number: 2, date: new Date("2026-10-02"), category: "B", supplierId: supplierB },
    ],
  });
});

afterAll(async () => {
  if (restaurantId) await db.restaurant.delete({ where: { id: restaurantId } });
});

describe("GET /api/operator/expenses sort", () => {
  it("fecha, proveedor y columna desconocida", async () => {
    const asc = await list("fechas=todas&sort=date&dir=asc&page=1");
    expect(asc.expenses.map((e) => e.category)).toEqual(["A", "B", "C"]);
    const desc = await list("fechas=todas&sort=date&dir=desc&page=1");
    expect(desc.expenses.map((e) => e.category)).toEqual(["C", "B", "A"]);
    const bySup = await list("fechas=todas&sort=supplier&dir=asc&page=1");
    expect(bySup.expenses[0]!.category).toBe("A");
    const unknown = await list("fechas=todas&sort=nope&dir=desc");
    expect(unknown.expenses[0]!.category).toBe("C");
    expect(unknown.expenses.map((e) => e.category)).toEqual(["C", "B", "A"]);
  });
});