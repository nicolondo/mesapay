// Mismo período, mismos registros y mismo día en la pantalla y en el Excel,
// contra PostgreSQL real y con los registros en el BORDE del mes:
//  · gastos (fecha de calendario): medianoche UTC del 1, mediodía del 30 y
//    medianoche UTC del 1 del mes siguiente;
//  · ventas (instante): 00:00 de Bogotá del 1, 11:30 p. m. de Bogotá del 30
//    (ya es el 1 en UTC) y 00:30 de Bogotá del 1 del mes siguiente.
// La pantalla se lee de sus propias APIs (lista de gastos y libro de ventas)
// con el formateador que usa cada una; el archivo, de la ruta de exportación.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { GET as listExpenses } from "../src/app/api/operator/expenses/route";
import { GET as books } from "../src/app/api/operator/accounting/books/route";
import { GET as exportBook } from "../src/app/api/operator/accounting/export/route";
import { calendarDay, instantDay } from "../src/lib/dates/exportDay";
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
vi.mock("next-intl/server", async () => (await import("../src/test/strictIntl")).strictIntlServer());

let restaurantId = "";
const cellDay = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : null);

beforeAll(async () => {
  const tenant = await db.restaurant.create({
    data: { name: "Bordes del mes", slug: `export-borders-${randomUUID()}`, country: "CO", enabledModules: ["accounting"], businessDayCutoffHour: 0 },
  });
  restaurantId = scope.restaurantId = tenant.id;
  await db.expense.createMany({
    data: [
      ["2026-11-01T00:00:00.000Z", "Gasto medianoche UTC del 1"],
      ["2026-11-30T17:00:00.000Z", "Gasto mediodía del 30"],
      ["2026-12-01T00:00:00.000Z", "Gasto medianoche UTC del 1 de diciembre"],
    ].map(([date, category], i) => ({
      restaurantId, recurring: false, number: i + 1, date: new Date(date!), category: category!,
      amountCents: 1_000_000, baseCents: 1_000_000, payableCents: 1_000_000, paidCents: 1_000_000,
    })),
  });
  const table = await db.table.create({ data: { restaurantId, number: 1, qrToken: `borders-${randomUUID()}` } });
  for (const [i, paidAt] of ["2026-11-01T05:00:00.000Z", "2026-12-01T04:30:00.000Z", "2026-12-01T05:30:00.000Z"].entries()) {
    await db.order.create({
      data: {
        restaurantId, tableId: table.id, shortCode: `BRD-${i}-${randomUUID().slice(0, 6)}`, status: "paid",
        subtotalCents: 100_000 * (i + 1), totalCents: 100_000 * (i + 1), paidAt: new Date(paidAt),
      },
    });
  }
});

afterAll(async () => {
  if (restaurantId) {
    await db.order.deleteMany({ where: { restaurantId } });
    await db.restaurant.delete({ where: { id: restaurantId } });
  }
  await db.$disconnect();
});

describe("período y día: pantalla = archivo", () => {
  it("gastos de noviembre: los mismos registros con el mismo día de calendario (el 1 es el 1)", async () => {
    const listRes = await listExpenses(new Request("http://localhost/api/operator/expenses?month=2026-11&sort=date&dir=asc"));
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as { expenses: { category: string; date: string }[] };
    // La lista pinta la fecha con `timeZone: "UTC"` (fecha de calendario).
    const screen = list.expenses.map((e) => [e.category, calendarDay(e.date)]);
    expect(screen).toEqual([
      ["Gasto medianoche UTC del 1", "2026-11-01"],
      ["Gasto mediodía del 30", "2026-11-30"],
    ]);
    const res = await exportBook(new Request("http://localhost/api/operator/accounting/export?book=expenses&month=2026-11&sort=date&dir=asc&format=xlsx"));
    expect(res.status).toBe(200);
    const [sheet] = await xlsxSheets(res);
    const file = dataRows(sheet!).filter((r) => r[1] instanceof Date).map((r) => [r[2], cellDay(r[1])]);
    expect(file).toEqual(screen);
  });

  it("libro de ventas de noviembre: los mismos cobros con el mismo día de Bogotá (11:30 p. m. del 30 es del 30)", async () => {
    const bookRes = await books(new Request("http://localhost/api/operator/accounting/books?book=sales&month=2026-11"));
    expect(bookRes.status).toBe(200);
    const book = (await bookRes.json()) as { orders: { shortCode: string; paidAt: string }[] };
    // El libro pinta `paidAt` con `formatDate` en la zona de Bogotá (instante).
    const screen = book.orders.map((o) => [o.shortCode, instantDay(o.paidAt)]);
    expect(screen.map((s) => s[1])).toEqual(["2026-11-01", "2026-11-30"]);
    const res = await exportBook(new Request("http://localhost/api/operator/accounting/export?book=sales&month=2026-11&format=xlsx"));
    const [sheet] = await xlsxSheets(res);
    const file = dataRows(sheet!).filter((r) => r[0] instanceof Date).map((r) => [r[1], cellDay(r[0])]);
    expect(file).toEqual(screen);
  });
});
