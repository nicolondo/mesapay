// Cobro individual EN SERIE (modo staff, «Individual»): tras cobrar a un
// comensal su chip queda marcado y el cobro pasa solo al siguiente
// pendiente. Los nombres se eligen para que una clave sin separador los
// confundiera (["An", "a"] y "Ana" concatenan igual); ver serialGuests.ts.

import { test, expect, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";

const application = new URL(process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3300");
const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
test.skip(
  !["localhost", "127.0.0.1"].includes(application.hostname)
    || !["localhost", "127.0.0.1"].includes(database.hostname)
    || !/^\/mesapay_.*(?:test|validation|browser)$/.test(database.pathname),
  "Serial guest charges require an isolated local application and database",
);
test.setTimeout(90_000);
test.use({ actionTimeout: 20_000, navigationTimeout: 60_000 });
const db = new PrismaClient();
const tenants: string[] = [];

// Precio de carta de cada comensal; el cobro suma 10 % de propina.
const GUESTS = [["An", 1_000_000], ["a", 2_000_000], ["Ana", 3_000_000]] as const;

async function fixture(page: Page) {
  const token = randomUUID();
  const password = `Serial-guest-${token}`;
  const restaurant = await db.restaurant.create({ data: {
    name: "Restaurante de cobro individual", slug: `serial-guest-${token}`,
    country: "CO", serviceMode: "table", enabledModules: [],
    kushkiMode: "mock", enabledPaymentMethods: ["cash"], salesTaxKind: "none",
    kitchenAutoFire: false, kitchenPrintEnabled: false, barPrintEnabled: false,
    invoiceAutoPrint: false, shiftPolicy: "global",
  } });
  tenants.push(restaurant.id);
  const user = await db.user.create({ data: {
    restaurantId: restaurant.id, role: "operator", name: "Personal de prueba",
    email: `serial-guest-${token}@example.test`, passwordHash: await bcrypt.hash(password, 4),
  } });
  const table = await db.table.create({ data: { restaurantId: restaurant.id, number: 1, qrToken: token } });
  const category = await db.category.create({ data: { restaurantId: restaurant.id, slug: "pruebas", label: "Platos" } });
  const total = GUESTS.reduce((sum, [, cents]) => sum + cents, 0);
  const order = await db.order.create({ data: {
    restaurantId: restaurant.id, tableId: table.id, shortCode: randomUUID(), status: "placed",
    subtotalCents: total, totalCents: total, simpleInvoiceEmail: "",
  } });
  const round = await db.round.create({ data: { orderId: order.id, seq: 1, status: "placed" } });
  for (const [guestName, cents] of GUESTS) {
    const dish = await db.menuItem.create({ data: {
      restaurantId: restaurant.id, categoryId: category.id, name: `Plato de ${guestName}`, priceCents: cents,
    } });
    await db.orderItem.create({ data: {
      orderId: order.id, roundId: round.id, menuItemId: dish.id, nameSnapshot: dish.name, guestName,
      qty: 1, priceCentsSnapshot: cents, kitchenStatus: "ready", servedAt: new Date(),
    } });
  }
  await db.shift.create({ data: { restaurantId: restaurant.id, openedById: user.id, openingCashCents: 0 } });
  await page.route(/^https?:\/\//, route =>
    ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname)
      ? route.continue() : route.abort());
  await page.context().addCookies([{ name: "MESAPAY_LOCALE", value: "es", domain: application.hostname, path: "/" }]);
  const headers = { "x-real-ip": `127.10.${parseInt(token.slice(0, 2), 16)}.${parseInt(token.slice(2, 4), 16)}` };
  await page.setExtraHTTPHeaders(headers);
  const csrf = await (await page.request.get("/api/auth/csrf")).json();
  const login = await page.request.post("/api/auth/callback/credentials", {
    headers: { ...headers, "X-Auth-Return-Redirect": "1" },
    form: { csrfToken: csrf.csrfToken, email: user.email, password, callbackUrl: `${application.origin}/operator/tables` },
  });
  expect(login.ok()).toBe(true);
  await page.goto(`/t/${restaurant.slug}/pay/${order.id}?op=1`);
  await page.waitForLoadState("networkidle").catch(() => {});
  return { order };
}

const guestChip = (page: Page, name: string) =>
  page.getByRole("button").filter({ has: page.locator("span", { hasText: new RegExp(`^${name}$`) }) });

async function cashCurrentGuest(page: Page, amount: string) {
  await page.getByRole("button", { name: new RegExp(`^Recibir en efectivo · \\$\\s?${amount}$`) }).click();
  const posting = page.waitForResponse(response => response.url().endsWith("/pay") && response.request().method() === "POST");
  await page.getByRole("button", { name: new RegExp(`^Confirmar cobro · \\$\\s?${amount}$`) }).click();
  const result = await posting;
  expect(result.ok()).toBe(true);
  return result.json() as Promise<{ paid: boolean }>;
}

test.afterEach(async () => {
  if (!tenants.length) return;
  const payments = await db.payment.findMany({ where: { order: { restaurantId: { in: tenants } } }, select: { id: true } });
  await db.financialOperation.deleteMany({ where: { paymentId: { in: payments.map(p => p.id) } } });
  await db.restaurant.deleteMany({ where: { id: { in: tenants } } });
  await db.platformEvent.deleteMany({ where: { restaurantId: { in: tenants } } });
  tenants.splice(0);
});
test.afterAll(() => db.$disconnect());

test("operador: el cobro individual en serie pasa solo al siguiente comensal", async ({ page }, info) => {
  const f = await fixture(page);
  await page.getByRole("button", { name: /^Individual/ }).click();
  await guestChip(page, "An").click();

  expect((await cashCurrentGuest(page, "11,000")).paid).toBe(false);
  // «An» queda cobrado y el cobro salta a «a» sin tocar nada.
  await expect(guestChip(page, "An")).toBeDisabled();
  await expect(page.getByRole("button", { name: /^Recibir en efectivo · \$\s?22,000$/ })).toBeVisible();
  await page.screenshot({ path: info.outputPath("serial-guest-second.png"), fullPage: true });

  expect((await cashCurrentGuest(page, "22,000")).paid).toBe(false);
  await expect(guestChip(page, "a")).toBeDisabled();
  await expect(page.getByRole("button", { name: /^Recibir en efectivo · \$\s?33,000$/ })).toBeVisible();
  await page.screenshot({ path: info.outputPath("serial-guest-third.png"), fullPage: true });

  expect((await cashCurrentGuest(page, "33,000")).paid).toBe(true);
  await expect(page).toHaveURL(/\/done(?:\?|$)/);
  const finished = await db.order.findUniqueOrThrow({ where: { id: f.order.id }, include: { payments: true } });
  expect(finished.status).toBe("paid");
  expect(finished.payments.filter(payment => payment.status === "approved")).toHaveLength(3);
});
