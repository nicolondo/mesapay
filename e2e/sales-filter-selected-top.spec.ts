import { test, expect } from "@playwright/test";
import bcrypt from "bcryptjs";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";

test.use({ actionTimeout: 15_000, navigationTimeout: 60_000 });

const base = new URL(process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3300");
const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
const sales = "/operator/reports/ventas";
const isolated =
  ["localhost", "127.0.0.1"].includes(base.hostname) &&
  ["localhost", "127.0.0.1"].includes(database.hostname) &&
  /^\/mesapay_.*validation$/.test(database.pathname);

let email = process.env.E2E_OPERATOR_EMAIL ?? "";
let password = process.env.E2E_OPERATOR_PASSWORD ?? "";
const db = isolated ? new PrismaClient() : null;
let restaurantId: string | undefined;

async function paidOrder(restaurantId: string, tableId: string, menuItemId: string, paidAt: Date, totalCents: number) {
  const order = await db!.order.create({
    data: {
      restaurantId,
      tableId,
      shortCode: randomUUID(),
      status: "paid",
      orderType: "dineIn",
      diners: 2,
      createdAt: paidAt,
      paidAt,
      subtotalCents: totalCents,
      taxCents: 0,
      tipCents: 0,
      discountCents: 0,
      totalCents,
    },
  });
  const round = await db!.round.create({ data: { orderId: order.id, seq: 1, status: "served", placedAt: paidAt } });
  await db!.orderItem.create({
    data: {
      orderId: order.id,
      roundId: round.id,
      menuItemId,
      nameSnapshot: "Venta",
      priceCentsSnapshot: totalCents,
      qty: 1,
    },
  });
  await db!.payment.create({
    data: { orderId: order.id, method: "cash", status: "approved", amountCents: totalCents, settledAt: paidAt, createdAt: paidAt },
  });
}

test.beforeAll(async () => {
  test.skip(!isolated, "Requires local app and validation database");
  if (process.env.E2E_OPERATOR_EMAIL && process.env.E2E_OPERATOR_PASSWORD) return;
  const slug = `ventas-pin-${randomUUID().slice(0, 8)}`;
  email = `${slug}@example.test`;
  password = `Fixture-${randomUUID().slice(0, 8)}!`;
  restaurantId = (
    await db!.restaurant.create({
      data: { slug, name: "Ventas pin E2E", country: "CO", enabledPaymentMethods: ["cash"], serviceMode: "table" },
    })
  ).id;
  await db!.user.create({
    data: { restaurantId, email, role: "operator", passwordHash: await bcrypt.hash(password, 10) },
  });
  const table = await db!.table.create({ data: { restaurantId, number: 1, qrToken: randomUUID() } });
  const category = await db!.category.create({ data: { restaurantId, slug: "fixture", label: "Fixture" } });
  const bebidas = await db!.category.create({ data: { restaurantId, slug: "bebidas", label: "Bebidas" } });
  const subJugos = await db!.category.create({
    data: { restaurantId, slug: "sub-jugos", label: "Sub jugos", parentId: bebidas.id },
  });
  const names = ["Producto Alfa", "Producto Medio", "Producto Zeta", "Producto Último"];
  const paidAt = new Date("2025-12-12T12:00:00-05:00");
  for (const name of names) {
    const item = await db!.menuItem.create({
      data: { restaurantId, categoryId: category.id, name, priceCents: 500_000, available: true },
    });
    await paidOrder(restaurantId, table.id, item.id, paidAt, 500_000);
  }
  const jugosItem = await db!.menuItem.create({
    data: { restaurantId, categoryId: subJugos.id, name: "Jugo fixture", priceCents: 300_000, available: true },
  });
  await paidOrder(restaurantId, table.id, jugosItem.id, paidAt, 300_000);
});

test.afterAll(async () => {
  if (restaurantId && db) {
    await db.restaurant.delete({ where: { id: restaurantId } }).catch(() => {});
    await db.$disconnect();
  }
});

test("productos y categorías aplicados quedan arriba en el desplegable", async ({ page }) => {
  test.skip(!isolated || !email || !password, "Requires local app, validation DB and credentials");
  test.setTimeout(180_000);
  await page.context().addCookies([{ name: "MESAPAY_LOCALE", value: "es", url: base.origin }]);
  const csrf = await (await page.request.get("/api/auth/csrf")).json();
  const response = await page.request.post("/api/auth/callback/credentials", {
    headers: { "X-Auth-Return-Redirect": "1" },
    form: { csrfToken: csrf.csrfToken, email, password, callbackUrl: base.origin + sales },
  });
  expect(response.ok()).toBe(true);
  await page.goto(sales);

  const productField = page.locator(".mp-sales-field", { has: page.getByText("Producto", { exact: true }) });
  const productTrigger = productField.getByRole("button").first();
  await productTrigger.click();
  const productList = productField.locator("[role=listbox]");
  await productList.locator("[role=option]", { hasText: "Producto Zeta" }).click();
  await productList.locator("[role=option]", { hasText: "Producto Último" }).click();
  await productField.getByRole("button", { name: "Aplicar" }).click();
  await expect(page).toHaveURL(/producto=/);
  await expect(productTrigger).toContainText("2 productos");

  await productTrigger.click();
  const productRows = productList.locator("[role=option]");
  await expect(productRows.nth(1)).toContainText("Producto Último");
  await expect(productRows.nth(2)).toContainText("Producto Zeta");
  await productList.locator("[role=option]", { hasText: "Producto Alfa" }).click();
  await expect(productRows.nth(1)).toContainText("Producto Último");
  await productField.getByRole("button", { name: "Aplicar" }).click();
  await expect(productTrigger).toContainText("3 productos");
  await productTrigger.click();
  await expect(productRows.nth(1)).toContainText("Producto Alfa");
  await expect(productRows.nth(2)).toContainText("Producto Último");
  await expect(productRows.nth(3)).toContainText("Producto Zeta");
  await productField.getByRole("button", { name: "Aplicar" }).click();

  await productTrigger.click();
  await page.keyboard.press("ArrowDown");
  await expect(productList.locator("[role=option][tabindex='0']")).toBeVisible();
  await page.keyboard.press("Escape");

  const categoryField = page.locator(".mp-sales-field", { has: page.getByText("Categoría", { exact: true }) });
  const categoryTrigger = categoryField.getByRole("button").first();
  await categoryTrigger.click();
  const categoryList = categoryField.locator("[role=listbox]");
  await categoryList.locator("[role=option]", { hasText: "Sub jugos" }).click();
  await categoryField.getByRole("button", { name: "Aplicar" }).click();
  await categoryTrigger.click();
  const catRows = categoryList.locator("[role=option]");
  await expect(catRows.nth(1)).toContainText("Bebidas");
  await expect(catRows.nth(2)).toContainText("Sub jugos");
  await page.keyboard.press("Escape");
});
