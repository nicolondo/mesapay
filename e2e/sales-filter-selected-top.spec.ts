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
  const paidAt = new Date("2026-12-12T12:00:00-05:00");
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

function salesFilters(page: import("@playwright/test").Page) {
  return page.locator("section.mp-sales-filters").first();
}

async function ensureMoreFiltersOpen(page: import("@playwright/test").Page) {
  const section = salesFilters(page);
  await expect(section).toBeVisible({ timeout: 30_000 });
  const dims = section.locator(".mp-sales-dims");
  if (await dims.isHidden()) {
    await page.getByRole("button", { name: /Más filtros/ }).click();
  }
  await expect(dims).toBeVisible({ timeout: 15_000 });
}

function dimensionField(page: import("@playwright/test").Page, label: "Producto" | "Categoría") {
  return salesFilters(page).locator(".mp-sales-dims .mp-sales-field").filter({
    has: page.getByText(label, { exact: true }),
  });
}

async function pointerActivate(locator: import("@playwright/test").Locator) {
  await locator.scrollIntoViewIfNeeded();
  if (test.info().project.name === "mobile") await locator.tap();
  else await locator.click();
}

async function applyDimension(field: import("@playwright/test").Locator) {
  const applyBtn = field.getByRole("button", { name: "Aplicar" });
  await applyBtn.scrollIntoViewIfNeeded();
  await pointerActivate(applyBtn);
}

async function tapPanelFooterGap(page: import("@playwright/test").Page, field: import("@playwright/test").Locator) {
  const clear = field.getByRole("button", { name: "Limpiar" });
  const apply = field.getByRole("button", { name: "Aplicar" });
  const c = await clear.boundingBox();
  const a = await apply.boundingBox();
  if (!c || !a) throw new Error("footer buttons not visible");
  const x = (c.x + c.width + a.x) / 2;
  const y = c.y + c.height / 2;
  if (test.info().project.name === "mobile") await page.touchscreen.tap(x, y);
  else await page.mouse.click(x, y);
}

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
  await ensureMoreFiltersOpen(page);

  const productField = dimensionField(page, "Producto");
  const productTrigger = productField.getByRole("button").first();
  await pointerActivate(productTrigger);
  const productList = productField.locator("[role=listbox]");
  const pick = async (name: string) => {
    const row = productList.getByRole("option", { name: new RegExp(name) });
    await pointerActivate(row);
    await expect(row).toHaveAttribute("aria-selected", "true");
  };
  await pick("Producto Zeta");
  await pick("Producto Último");
  await Promise.all([
    page.waitForURL(/producto=/, { timeout: 20_000, waitUntil: "commit" }),
    applyDimension(productField),
  ]);
  await expect(productTrigger).toContainText("2 productos");

  await pointerActivate(productTrigger);
  const clearBtn = productField.getByRole("button", { name: "Limpiar" });
  await pointerActivate(clearBtn);
  await expect(productField.locator("[role=dialog]")).toBeVisible();
  await expect(productList.getByRole("option", { name: /Producto Zeta/ })).toHaveAttribute("aria-selected", "false");
  await pick("Producto Zeta");
  await tapPanelFooterGap(page, productField);
  await expect(productField.locator("[role=dialog]")).toBeVisible();
  await expect(productList.getByRole("option", { name: /Producto Zeta/ })).toHaveAttribute("aria-selected", "true");
  await pointerActivate(page.getByText("Período", { exact: true }));
  await expect(productField.locator("[role=dialog]")).toBeHidden();
  await expect(productTrigger).toContainText("2 productos");
  await page.keyboard.press("Escape");

  await pointerActivate(productTrigger);
  const productRows = productList.locator("[role=option]");
  await expect(productRows.nth(1)).toContainText("Producto Último");
  await expect(productRows.nth(2)).toContainText("Producto Zeta");
  await pointerActivate(productList.getByRole("option", { name: /Producto Alfa/ }));
  await expect(productRows.nth(1)).toContainText("Producto Último");
  await applyDimension(productField);
  await expect(productTrigger).toContainText("3 productos");
  await pointerActivate(productTrigger);
  await expect(productRows.nth(1)).toContainText("Producto Alfa");
  await expect(productRows.nth(2)).toContainText("Producto Último");
  await expect(productRows.nth(3)).toContainText("Producto Zeta");
  await applyDimension(productField);

  await pointerActivate(productTrigger);
  await page.keyboard.press("ArrowDown");
  await expect(productList.locator("[role=option][tabindex='0']")).toBeVisible();
  await page.keyboard.press("Escape");

  const categoryField = dimensionField(page, "Categoría");
  const categoryTrigger = categoryField.getByRole("button").first();
  await pointerActivate(categoryTrigger);
  const categoryList = categoryField.locator("[role=listbox]");
  const subJugos = categoryList.getByRole("option", { name: /Sub jugos/ });
  await pointerActivate(subJugos);
  await Promise.all([
    page.waitForURL(/categoria=/, { timeout: 20_000, waitUntil: "commit" }),
    applyDimension(categoryField),
  ]);
  await pointerActivate(categoryTrigger);
  const catRows = categoryList.locator("[role=option]");
  await expect(catRows.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(catRows.nth(1)).toContainText("Sub jugos");
  await expect(catRows.nth(1)).not.toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Escape");
});
