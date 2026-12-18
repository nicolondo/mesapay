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

test.beforeAll(async () => {
  test.skip(!isolated, "Requires local app and validation database");
  if (process.env.E2E_OPERATOR_EMAIL && process.env.E2E_OPERATOR_PASSWORD) return;
  const slug = `ventas-mem-${randomUUID().slice(0, 8)}`;
  email = `${slug}@example.test`;
  password = `Fixture-${randomUUID().slice(0, 8)}!`;
  restaurantId = (
    await db!.restaurant.create({
      data: { slug, name: "Ventas memoria E2E", country: "CO", enabledPaymentMethods: ["cash"], serviceMode: "table" },
    })
  ).id;
  await db!.user.create({
    data: { restaurantId, email, role: "operator", passwordHash: await bcrypt.hash(password, 10) },
  });
  const table = await db!.table.create({ data: { restaurantId, number: 1, qrToken: randomUUID() } });
  const category = await db!.category.create({ data: { restaurantId, slug: "fixture", label: "Fixture" } });
  const item = await db!.menuItem.create({
    data: { restaurantId, categoryId: category.id, name: "Plato fixture", priceCents: 500_000, available: true },
  });
  const paidAt = new Date("2025-12-12T12:00:00-05:00");
  const order = await db!.order.create({
    data: {
      restaurantId,
      tableId: table.id,
      shortCode: randomUUID(),
      status: "paid",
      orderType: "dineIn",
      diners: 2,
      createdAt: paidAt,
      paidAt,
      subtotalCents: 500_000,
      taxCents: 0,
      tipCents: 0,
      discountCents: 0,
      totalCents: 500_000,
    },
  });
  const round = await db!.round.create({
    data: { orderId: order.id, seq: 1, status: "served", placedAt: paidAt },
  });
  await db!.orderItem.create({
    data: {
      orderId: order.id,
      roundId: round.id,
      menuItemId: item.id,
      nameSnapshot: "Plato fixture",
      priceCentsSnapshot: 500_000,
      qty: 1,
    },
  });
  await db!.payment.create({
    data: { orderId: order.id, method: "cash", status: "approved", amountCents: 500_000, settledAt: paidAt, createdAt: paidAt },
  });
});

test.afterAll(async () => {
  if (restaurantId && db) {
    await db.restaurant.delete({ where: { id: restaurantId } }).catch(() => {});
    await db.$disconnect();
  }
});

test("restores the time axis but not period; reset to default axis sticks", async ({ page }) => {
  test.skip(!isolated || !email || !password, "Requires local app, validation database and operator credentials");
  test.setTimeout(180_000);
  await page.context().addCookies([{ name: "MESAPAY_LOCALE", value: "es", url: base.origin }]);
  const csrf = await (await page.request.get("/api/auth/csrf")).json();
  const response = await page.request.post("/api/auth/callback/credentials", {
    headers: { "X-Auth-Return-Redirect": "1" },
    form: { csrfToken: csrf.csrfToken, email, password, callbackUrl: base.origin + sales },
  });
  expect(response.ok()).toBe(true);

  await page.goto(sales);
  const period = page.getByRole("combobox", { name: /^Período/ });
  const payment = page.getByRole("radio", { name: "Hora del pago" });
  const order = page.getByRole("radio", { name: "Hora del pedido" });
  await expect(period).toHaveValue("mes");
  await payment.click();
  await expect(payment).toBeChecked();
  await period.selectOption("ayer");
  await expect(page).toHaveURL(/periodo=ayer/);
  await page.goto("/operator");
  await page.goto(sales);
  await expect(period).toHaveValue("mes");
  await expect(payment).toBeChecked();
  await expect(page).not.toHaveURL(/periodo=ayer/);

  await order.click();
  await expect(order).toBeChecked();
  await expect(page).toHaveURL(/periodo=mes/);
  await page.goto("/operator");
  await page.goto(sales);
  await expect(period).toHaveValue("mes");
  await expect(order).toBeChecked();
  await expect(page.getByRole("radio", { name: "Hora del pago" })).not.toBeChecked();

  await page.goto(sales + "?comparar=no");
  await expect(period).toHaveValue("mes");
  await expect(order).toBeChecked();
  await period.selectOption("semana");
  await expect(page).toHaveURL(/periodo=semana/);
  await page.goto(sales);
  await expect(period).toHaveValue("mes");
  await period.selectOption("30d");
  await expect(page).toHaveURL(/periodo=30d/);
  await page.goto(sales);
  await expect(period).toHaveValue("mes");
});
