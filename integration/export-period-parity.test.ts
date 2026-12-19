// Mismo período, mismos registros y mismo día en la pantalla y en el Excel,
// contra PostgreSQL real, con los valores que el sistema ESCRIBE y en el borde
// del mes:
//  · gastos: mediodía de Bogotá (17:00Z) del último día del mes anterior, del
//    1, del 30 y del 1 del mes siguiente;
//  · ventas y compras (instantes): 00:30Z y 04:59Z del 1 (aún el 31 en
//    Bogotá), 05:00Z y 17:00Z del 1, 04:30Z del 1 del mes siguiente (el 30 en
//    Bogotá) y 05:00Z de ese 1; vencimientos por defecto de noche (instante) y
//    elegidos por el operador (17:00Z).
// La pantalla se lee de SUS APIs (lista de gastos, libros) y su día se calcula
// con su formateador (`formatDate`, zona de Bogotá); el archivo, de la ruta de
// exportación.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { GET as listExpenses } from "../src/app/api/operator/expenses/route";
import { GET as books } from "../src/app/api/operator/accounting/books/route";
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
vi.mock("next-intl/server", async () => (await import("../src/test/strictIntl")).strictIntlServer());

let restaurantId = "";
/** El día que pinta la pantalla: `formatDate` usa la zona de Bogotá. */
const screenDay = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Bogota" }).format(new Date(iso));
const cellDay = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : null);

const INSTANTS = {
  "00:30Z del 1": "2026-11-01T00:30:00.000Z",
  "04:59Z del 1": "2026-11-01T04:59:00.000Z",
  "05:00Z del 1": "2026-11-01T05:00:00.000Z",
  "17:00Z del 1": "2026-11-01T17:00:00.000Z",
  "04:30Z del 1/12": "2026-12-01T04:30:00.000Z",
  "05:00Z del 1/12": "2026-12-01T05:00:00.000Z",
};

beforeAll(async () => {
  const tenant = await db.restaurant.create({
    data: { name: "Bordes del mes", slug: `export-borders-${randomUUID()}`, country: "CO", enabledModules: ["accounting", "purchasing"], businessDayCutoffHour: 0 },
  });
  restaurantId = scope.restaurantId = tenant.id;
  await db.expense.createMany({
    data: [
      ["2026-10-31T17:00:00.000Z", "Gasto del 31 de octubre"],
      ["2026-11-01T17:00:00.000Z", "Gasto del 1"],
      ["2026-11-30T17:00:00.000Z", "Gasto del 30"],
      ["2026-12-01T17:00:00.000Z", "Gasto del 1 de diciembre"],
    ].map(([date, category], i) => ({
      restaurantId, recurring: false, number: i + 1, date: new Date(date!), category: category!,
      amountCents: 1_000_000, baseCents: 1_000_000, payableCents: 1_000_000, paidCents: 1_000_000,
    })),
  });
  const table = await db.table.create({ data: { restaurantId, number: 1, qrToken: `borders-${randomUUID()}` } });
  const supplier = await db.supplier.create({ data: { restaurantId, name: "Proveedor de borde" } });
  let n = 0;
  for (const [label, at] of Object.entries(INSTANTS)) {
    n++;
    await db.order.create({
      data: { restaurantId, tableId: table.id, shortCode: `BRD-${n}-${randomUUID().slice(0, 6)}`, status: "paid", subtotalCents: 100_000 * n, totalCents: 100_000 * n, paidAt: new Date(at) },
    });
    // Compras: recibida en el instante; vencimiento por defecto (instante + 30 días) o elegido (17:00Z).
    const due = n % 2 ? new Date(new Date(at).getTime() + 30 * 86_400_000) : new Date("2026-12-15T17:00:00.000Z");
    await db.purchaseOrder.create({
      data: { restaurantId, supplierId: supplier.id, number: n, status: "received", receivedAt: new Date(at), invoiceDueAt: due, supplierInvoiceNumber: label },
    });
  }
});

afterAll(async () => {
  if (restaurantId) {
    await db.order.deleteMany({ where: { restaurantId } });
    await db.purchaseOrder.deleteMany({ where: { restaurantId } });
    await db.restaurant.delete({ where: { id: restaurantId } });
  }
  await db.$disconnect();
});

describe("período y día: pantalla = archivo (valores reales de borde)", () => {
  it("gastos de noviembre: los mismos registros, con el mismo día", async () => {
    const list = (await (await listExpenses(new Request("http://localhost/api/operator/expenses?month=2026-11&sort=date&dir=asc"))).json()) as {
      expenses: { category: string; date: string }[];
    };
    const screen = list.expenses.map((e) => [e.category, screenDay(e.date)]);
    expect(screen).toEqual([
      ["Gasto del 1", "2026-11-01"],
      ["Gasto del 30", "2026-11-30"],
    ]);
    const [sheet] = await xlsxSheets(await exportBook(new Request("http://localhost/api/operator/accounting/export?book=expenses&month=2026-11&sort=date&dir=asc&format=xlsx")));
    expect(dataRows(sheet!).filter((r) => r[1] instanceof Date).map((r) => [r[2], cellDay(r[1])])).toEqual(screen);
  });

  it("libro de ventas de noviembre: 00:30Z y 04:59Z del 1 son de octubre (en pantalla y en el archivo); 04:30Z del 1/12 es del 30", async () => {
    const book = (await (await books(new Request("http://localhost/api/operator/accounting/books?book=sales&month=2026-11"))).json()) as {
      orders: { shortCode: string; paidAt: string }[];
    };
    const screen = book.orders.map((o) => [o.shortCode, screenDay(o.paidAt)]);
    expect(screen.map((s) => s[1])).toEqual(["2026-11-01", "2026-11-01", "2026-11-30"]);
    const [sheet] = await xlsxSheets(await exportBook(new Request("http://localhost/api/operator/accounting/export?book=sales&month=2026-11&format=xlsx")));
    expect(dataRows(sheet!).filter((r) => r[0] instanceof Date).map((r) => [r[1], cellDay(r[0])])).toEqual(screen);
  });

  it("libro de compras de noviembre: mismas compras; recepción y vencimiento (por defecto de noche o elegido) con el día de la pantalla", async () => {
    const book = (await (await books(new Request("http://localhost/api/operator/accounting/books?book=purchases&month=2026-11"))).json()) as {
      rows: { supplierInvoiceNumber: string; receivedAt: string; invoiceDueAt: string | null }[];
    };
    const screen = book.rows.map((r) => [r.supplierInvoiceNumber, screenDay(r.receivedAt), r.invoiceDueAt ? screenDay(r.invoiceDueAt) : null]);
    expect(screen.map((s) => s[0])).toEqual(["05:00Z del 1", "17:00Z del 1", "04:30Z del 1/12"]);
    const [sheet] = await xlsxSheets(await exportBook(new Request("http://localhost/api/operator/accounting/export?book=purchases&month=2026-11&format=xlsx")));
    const file = dataRows(sheet!)
      .filter((r) => r[0] instanceof Date)
      .map((r) => {
        const dates = r.filter((c) => c instanceof Date).map(cellDay);
        return [r[3], dates[0], dates[1] ?? null];
      });
    expect(file).toEqual(screen);
  });
});
