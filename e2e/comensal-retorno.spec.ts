/**
 * E2E: retorno tras auth del comensal, autoidentificación y buscador.
 * DB: mesapay_retorno_validation @ 127.0.0.1:5545 · servidor: next start :3300
 */
import { test, expect, type Page, type BrowserContext } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import es from "../messages/es.json";
import {
  hashMagicLinkToken,
  MAGIC_LINK_TTL_MS,
} from "../src/lib/magicLink";
import { recipientHash, customerIdentityHash } from "../src/lib/verifiedDinerCustomer";

const db = new PrismaClient();
const tAuth = es.customerAuth;
const tMenu = es.menu;

const SCRATCH =
  "/private/tmp/claude-501/-Users-nicolas-Documents-APPS-MESAPAY/cfb00752-6d82-4c78-aa03-d048f1179049/scratchpad/comensal-retorno";

const SLUG = "casa-teresita";
const DINER_EMAIL = "cliente@mesapay.co";
const DINER_PASSWORD = "mesapay123";

let table1Qr = "";
let table2Qr = "";
let table1Id = "";
let table2Id = "";
let restaurantId = "";
let menuFromTable1 = "";

async function loginPassword(page: Page, from: string | null) {
  const q = from
    ? `?${new URLSearchParams({ from })}`
    : "";
  await page.goto(`/t/${SLUG}/cuenta/entrar${q}`);
  await page.waitForSelector("#password");
  await page.locator("#identifier").fill(DINER_EMAIL);
  await page.locator("#password").fill(DINER_PASSWORD);
  await Promise.all([
    page.waitForURL(new RegExp(`/t/${SLUG}/menu`), { timeout: 20_000 }),
    page.getByRole("button", { name: tAuth.loginSubmit, exact: true }).click(),
  ]);
}

async function dismissNameIfNeeded(page: Page) {
  const dialog = page.getByRole("dialog", { name: tMenu.whatToCallYou, exact: true });
  if (await dialog.isVisible().catch(() => false)) {
    await dialog.getByRole("textbox", { name: tMenu.namePlaceholder, exact: true }).fill("Comensal e2e");
    await dialog.getByRole("button", { name: tMenu.save, exact: true }).click();
    await expect(dialog).not.toBeVisible();
  }
}

test.beforeAll(async () => {
  const restaurant = await db.restaurant.findUniqueOrThrow({
    where: { slug: SLUG },
    select: { id: true },
  });
  restaurantId = restaurant.id;
  const pwHash = await bcrypt.hash(DINER_PASSWORD, 10);
  await db.diner.updateMany({
    where: { restaurantId, email: DINER_EMAIL },
    data: { passwordHash: pwHash },
  });
  const tables = await db.table.findMany({
    where: { restaurantId, number: { in: [1, 2] } },
    orderBy: { number: "asc" },
    select: { id: true, number: true, qrToken: true },
  });
  const t1 = tables.find((t) => t.number === 1);
  const t2 = tables.find((t) => t.number === 2);
  if (!t1?.qrToken || !t2?.qrToken) throw new Error("Seed tables missing");
  table1Id = t1.id;
  table2Id = t2.id;
  table1Qr = t1.qrToken;
  table2Qr = t2.qrToken;
  menuFromTable1 = `/t/${SLUG}/menu?table=${encodeURIComponent(table1Qr)}`;
});

async function resetDinerFixture() {
  const pwHash = await bcrypt.hash(DINER_PASSWORD, 10);
  await db.dinerSession.updateMany({
    where: { diner: { restaurantId, email: DINER_EMAIL } },
    data: { revokedAt: new Date() },
  });
  await db.order.deleteMany({
    where: { restaurantId, shortCode: { startsWith: "RETORNO-E2E-" } },
  });
  const diner = await db.diner.findFirst({
    where: { restaurantId, email: DINER_EMAIL },
    select: { id: true },
  });
  if (diner) {
    await db.billingCustomer.deleteMany({
      where: { restaurantId, email: DINER_EMAIL, customerName: "Cliente Demo E2E" },
    });
    await db.diner.update({
      where: { id: diner.id },
      data: {
        passwordHash: pwHash,
        billingCustomerId: null,
        verifiedCustomerHash: null,
      },
    });
    await db.dinerMagicLink.deleteMany({ where: { dinerId: diner.id } });
  }
}

test.beforeEach(async () => {
  await resetDinerFixture();
});

test.afterEach(async () => {
  await resetDinerFixture();
});

test("login por contraseña vuelve a la carta con aviso", async ({ page }) => {
  await page.goto(menuFromTable1);
  await loginPassword(page, menuFromTable1);
  await expect(
    page.getByRole("status").filter({ hasText: /Sesión iniciada/i }),
  ).toBeVisible({ timeout: 15_000 });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: `${SCRATCH}/carta-sesion-390.png` });
});

test("destino malicioso cae en la carta propia", async ({ page }) => {
  await loginPassword(page, "//evil.com");
  await expect(page).toHaveURL(new RegExp(`/t/${SLUG}/menu`));
  expect(page.url()).not.toContain("evil");
});

test("magic link: canje en otra pestaña y la original vuelve sola", async ({
  browser,
}) => {
  const diner = await db.diner.findFirstOrThrow({
    where: { restaurantId, email: DINER_EMAIL },
    select: { id: true, email: true },
  });
  const token = randomBytes(32).toString("hex");
  await db.dinerMagicLink.create({
    data: {
      tokenHash: hashMagicLinkToken(token),
      recipientHash: recipientHash(diner.email),
      dinerId: diner.id,
      expiresAt: new Date(Date.now() + MAGIC_LINK_TTL_MS),
    },
  });

  const context: BrowserContext = await browser.newContext({ locale: "es-CO" });
  const waitTab = await context.newPage();
  const redeemTab = await context.newPage();

  await waitTab.route(`**/api/tenant/${SLUG}/diner/magic-link`, async (route) => {
    if (route.request().method() === "POST") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, sentTo: "cl***@mesapay.co" }),
      });
      return;
    }
    await route.continue();
  });

  await waitTab.goto(
    `/t/${SLUG}/cuenta/entrar?${new URLSearchParams({ from: menuFromTable1 })}`,
  );
  await waitTab.getByRole("button", { name: tAuth.magicToggle }).click();
  await waitTab.locator("#identifier").fill(DINER_EMAIL);
  await waitTab.getByRole("button", { name: tAuth.magicSubmit, exact: true }).click();
  await expect(waitTab.getByRole("heading", { name: tAuth.magicSentTitle })).toBeVisible();

  await redeemTab.goto(
    `/t/${SLUG}/cuenta/enlace/${token}?${new URLSearchParams({ from: menuFromTable1 })}`,
  );
  await redeemTab.getByRole("button", { name: tAuth.linkSubmit, exact: true }).click();
  await expect(redeemTab).toHaveURL(new RegExp(`/t/${SLUG}/menu`));

  await expect(waitTab).toHaveURL(new RegExp(`/t/${SLUG}/menu`), { timeout: 20_000 });
  await context.close();
});

test("tras login desde la carta aplica descuento en pedido abierto", async ({
  page,
}) => {
  const diner = await db.diner.findFirstOrThrow({
    where: { restaurantId, email: DINER_EMAIL },
    select: { id: true, email: true, name: true, cedula: true },
  });
  const customer = await db.billingCustomer.create({
    data: {
      restaurantId,
      customerName: "Cliente Demo E2E",
      email: diner.email,
      docType: "CC",
      docNumber: diner.cedula ?? "1020304050",
      discountEnabled: true,
      discountBps: 1000,
      selfService: false,
    },
  });
  await db.diner.update({
    where: { id: diner.id },
    data: {
      billingCustomerId: customer.id,
      verifiedCustomerHash: customerIdentityHash(customer),
      emailVerifiedAt: new Date(),
    },
  });
  const order = await db.order.create({
    data: {
      restaurantId,
      tableId: table1Id,
      shortCode: `RETORNO-E2E-${randomUUID().slice(0, 8)}`,
      status: "open",
    },
  });

  await page.goto(menuFromTable1);
  await dismissNameIfNeeded(page);
  await page.getByRole("button", { name: /Comensal e2e|Yo soy/i }).first().click();
  await page.getByRole("link", { name: tMenu.haveAccount }).click();
  await page.waitForURL(/\/cuenta\/entrar/);
  await page.locator("#identifier").fill(DINER_EMAIL);
  await page.locator("#password").fill(DINER_PASSWORD);
  await page.getByRole("button", { name: tAuth.loginSubmit, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/t/${SLUG}/menu`));
  await expect(
    page.getByRole("status").filter({ hasText: /descuento/i }),
  ).toBeVisible({ timeout: 15_000 });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: `${SCRATCH}/carta-descuento-390.png` });

});

test("otra mesa con sesión no autoidentifica", async ({ page }) => {
  await loginPassword(page, menuFromTable1);
  await expect(page).toHaveURL(new RegExp(`/t/${SLUG}/menu`));

  await db.order.create({
    data: {
      restaurantId,
      tableId: table2Id,
      shortCode: `RETORNO-E2E-${randomUUID().slice(0, 8)}`,
      status: "open",
    },
  });

  const menu2 = `/t/${SLUG}/menu?table=${encodeURIComponent(table2Qr)}`;
  await page.goto(menu2);
  await dismissNameIfNeeded(page);
  await expect(
    page.getByRole("status").filter({ hasText: /descuento/i }),
  ).toHaveCount(0, { timeout: 3000 });
});

test("buscador: foco selecciona todo y la X quita foco", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(menuFromTable1);
  await dismissNameIfNeeded(page);
  const search = page.getByRole("searchbox", { name: tMenu.searchPlaceholder });
  await search.fill("postre");
  await search.blur();
  await search.click();
  await expect
    .poll(async () => search.evaluate((el) => (el as HTMLInputElement).selectionStart))
    .toBe(0);
  const len = await search.inputValue().then((v) => v.length);
  await expect
    .poll(async () => search.evaluate((el) => (el as HTMLInputElement).selectionEnd))
    .toBe(len);
  await search.locator("..").getByLabel(tMenu.clearSearch, { exact: true }).click();
  await expect(search).toHaveValue("");
  const isCoarse = await page.evaluate(
    () => window.matchMedia("(pointer: coarse)").matches,
  );
  if (isCoarse) {
    await expect
      .poll(async () =>
        page.evaluate(() => document.activeElement?.tagName?.toLowerCase() ?? ""),
      )
      .not.toBe("input");
  }
  await page.screenshot({ path: `${SCRATCH}/buscador-seleccion-390.png` });
});

test.afterAll(async () => {
  await db.$disconnect();
});