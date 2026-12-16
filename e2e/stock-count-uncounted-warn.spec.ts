import { test, expect, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import {
  advancePastUncountedIfNeeded,
  clickUncountedPrimary,
  clickUncountedProceed,
  countSearch,
  countSheet,
  countUncountedDialog,
  expectUncountedWarning,
  expectUncountedDialogButtonsWithin,
  focusTrapCycles,
  quantityField,
} from "./countSheetHelpers";

const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
test.skip(
  !["127.0.0.1", "localhost"].includes(database.hostname)
    || !/^\/mesapay_.*validation$/.test(database.pathname)
    || !/^http:\/\//.test(process.env.PLAYWRIGHT_BASE_URL ?? ""),
  "Isolated local app and validation database required",
);
const db = new PrismaClient();
const SCRATCH = process.env.COUNT_E2E_SCRATCH
  ?? "/private/tmp/claude-501/-Users-nicolas-Documents-APPS-MESAPAY/cfb00752-6d82-4c78-aa03-d048f1179049/scratchpad/conteo-aviso";

async function loginOperator(page: Page, email: string, password: string) {
  await page.route(/^https?:\/\//, (route) => ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  await Promise.all([
    page.waitForResponse((response) => response.url().endsWith("/api/auth/session") && response.ok()),
    page.goto("/signin"),
  ]);
  await page.getByLabel("Correo", { exact: true }).fill(email);
  await page.getByLabel("Contraseña", { exact: true }).fill(password);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((url) => url.pathname === "/operator");
}

async function openNewCount(page: Page) {
  await page.goto("/operator/inventario?tab=conteos");
  await page.getByRole("button", { name: "Nuevo conteo", exact: true }).click();
  await page.getByRole("button", { name: "Crear conteo", exact: true }).click();
  await expect(page.getByLabel("Escanear código de barras", { exact: true })).toBeVisible();
}

type Seed = { restaurantId: string; userId: string; items: Record<string, { id: string; barcode?: string }> };

async function seedCount(items: { name: string; barcode?: string; qty?: number }[]): Promise<Seed & { email: string; password: string; cleanup: () => Promise<void> }> {
  const token = randomUUID();
  const password = `Uncounted-${token}`;
  const restaurant = await db.restaurant.create({ data: { name: "Aviso sin contar QA", slug: `uncounted-${token}`, enabledModules: ["inventory"] } });
  const user = await db.user.create({ data: { email: `uncounted-${token}@example.test`, passwordHash: await bcrypt.hash(password, 10), role: "operator", restaurantId: restaurant.id } });
  const map: Record<string, { id: string; barcode?: string }> = {};
  for (const [index, item] of items.entries()) {
    const ing = await db.ingredient.create({ data: {
      restaurantId: restaurant.id, name: item.name, measureKind: "count", barcode: item.barcode ?? null,
      stockLevel: item.qty === undefined ? undefined : { create: { restaurantId: restaurant.id, qtyBase: item.qty, totalValueCents: item.qty } },
    } });
    map[item.name] = { id: ing.id, barcode: item.barcode };
  }
  return {
    restaurantId: restaurant.id,
    userId: user.id,
    items: map,
    email: user.email,
    password,
    cleanup: async () => {
      await db.restaurant.delete({ where: { id: restaurant.id } });
      await db.user.deleteMany({ where: { id: user.id } });
    },
  };
}

function shot(page: Page, path: string) {
  return page.screenshot({ path, fullPage: false });
}

test.beforeAll(() => {
  mkdirSync(SCRATCH, { recursive: true });
});

test("sin contar en el primer conteo: aviso, seguir contando y continuar", async ({ page }, testInfo) => {
  test.setTimeout(150_000);
  const width = testInfo.project.use.viewport?.width ?? 390;
  const suffix = width <= 400 ? "390" : "1280";
  const seed = await seedCount([
    { name: "Arroz", barcode: "AVISO-ARROZ", qty: 10_000 },
    { name: "Harina", barcode: "AVISO-HARINA", qty: 6000 },
    { name: "Sal", qty: 2000 },
  ]);
  try {
    await loginOperator(page, seed.email, seed.password);
    await openNewCount(page);
    await quantityField(page, "Arroz").fill("10");
    await page.getByRole("button", { name: "Ver preliminar", exact: true }).click();
    await expectUncountedWarning(page, 2, 3);
    const dialogInitial = countUncountedDialog(page);
    await expectUncountedDialogButtonsWithin(dialogInitial);
    await shot(page, `${SCRATCH}/aviso-inicial-preliminar-${suffix}.png`);
    await clickUncountedPrimary(page, "Seguir contando");
    await expect(page.getByRole("button", { name: /^Pendientes 2$/, exact: true })).toHaveAttribute("aria-pressed", "true");
    const harina = quantityField(page, "Harina");
    await expect(harina).toBeFocused({ timeout: 10_000 });
    await expect(harina).toHaveValue("");

    await page.getByRole("button", { name: "Ver preliminar", exact: true }).click();
    await clickUncountedProceed(page, "Ver preliminar de todos modos");
    await expect(page.getByRole("button", { name: "Iniciar conteo definitivo", exact: true })).toBeVisible();
    expect(await db.stockCount.findFirstOrThrow({ where: { restaurantId: seed.restaurantId } })).toMatchObject({ preliminaryAt: expect.any(Date) });
  } finally {
    await seed.cleanup();
  }
});

test("preliminar con sin contar: aviso al iniciar el definitivo", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const width = testInfo.project.use.viewport?.width ?? 390;
  const suffix = width <= 400 ? "390" : "1280";
  const seed = await seedCount([
    { name: "Arroz", qty: 10_000 },
    { name: "Harina", qty: 6000 },
  ]);
  try {
    await loginOperator(page, seed.email, seed.password);
    await openNewCount(page);
    await quantityField(page, "Arroz").fill("10");
    await page.getByRole("button", { name: "Ver preliminar", exact: true }).click();
    await advancePastUncountedIfNeeded(page, "Ver preliminar de todos modos");
    await page.getByRole("button", { name: "Iniciar conteo definitivo", exact: true }).click();
    await expectUncountedWarning(page, 1, 2);
    const dialogRecount = countUncountedDialog(page);
    await expect(dialogRecount).toContainText(/quedó 1 insumo sin contar/i);
    await expectUncountedDialogButtonsWithin(dialogRecount);
    await shot(page, `${SCRATCH}/aviso-preliminar-definitivo-${suffix}.png`);
    await shot(page, `${SCRATCH}/aviso-preliminar-definitivo-1-pendiente-${suffix}.png`);
    await clickUncountedProceed(page, "Iniciar conteo definitivo");
    await expect(page.getByLabel("Escanear código de barras", { exact: true })).toBeFocused();
  } finally {
    await seed.cleanup();
  }
});

test("sin insumos pendientes no muestra aviso", async ({ page }) => {
  test.setTimeout(90_000);
  const seed = await seedCount([{ name: "Arroz", qty: 10_000 }, { name: "Harina", qty: 6000 }]);
  try {
    await loginOperator(page, seed.email, seed.password);
    await openNewCount(page);
    await quantityField(page, "Arroz").fill("10");
    await quantityField(page, "Harina").fill("6");
    await page.getByRole("button", { name: "Ver preliminar", exact: true }).click();
    await expect(countUncountedDialog(page)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Iniciar conteo definitivo", exact: true })).toBeVisible();
  } finally {
    await seed.cleanup();
  }
});

test("Enter en el buscador enfoca la cantidad o el código de barras", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const width = testInfo.project.use.viewport?.width ?? 390;
  const suffix = width <= 400 ? "390" : "1280";
  const seed = await seedCount([
    { name: "Aceite", barcode: "ENTER-ACEITE", qty: 5000 },
    { name: "Azúcar", qty: 4000 },
    { name: "Miel", qty: 3000 },
  ]);
  try {
    await loginOperator(page, seed.email, seed.password);
    await openNewCount(page);
    const search = countSearch(page);
    await search.fill("miel");
    await search.press("Enter");
    const miel = quantityField(page, "Miel");
    await expect(miel).toBeFocused();
    expect(await miel.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd])).toEqual([0, 0]);
    await shot(page, `${SCRATCH}/busqueda-enter-foco-${suffix}.png`);

    await search.fill("ENTER-ACEITE");
    await search.press("Enter");
    const aceite = quantityField(page, "Aceite");
    await expect(aceite).toBeFocused();

    await search.fill("zzz-sin-resultados");
    await search.press("Enter");
    await expect(search).toBeFocused();
  } finally {
    await seed.cleanup();
  }
});

test("aviso en singular al pasar a preliminar con un insumo sin contar", async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  const width = testInfo.project.use.viewport?.width ?? 390;
  const suffix = width <= 400 ? "390" : "1280";
  const seed = await seedCount([{ name: "Arroz", qty: 10_000 }, { name: "Harina", qty: 6000 }]);
  try {
    await loginOperator(page, seed.email, seed.password);
    await openNewCount(page);
    await quantityField(page, "Arroz").fill("10");
    await page.getByRole("button", { name: "Ver preliminar", exact: true }).click();
    const dialog = countUncountedDialog(page);
    await expect(dialog).toContainText(/Falta 1 insumo por contar/i);
    await expect(dialog).toContainText(/de 2 inventariables/i);
    await expect(dialog).toContainText(/contar ese insumo/i);
    await expectUncountedDialogButtonsWithin(dialog);
    await shot(page, `${SCRATCH}/aviso-inicial-1-pendiente-${suffix}.png`);
  } finally {
    await seed.cleanup();
  }
});

test("accesibilidad del aviso: foco, Escape y ciclo Tab", async ({ page, browserName }) => {
  test.setTimeout(90_000);
  const seed = await seedCount([{ name: "Arroz", qty: 10_000 }, { name: "Harina", qty: 6000 }]);
  try {
    await loginOperator(page, seed.email, seed.password);
    await openNewCount(page);
    await quantityField(page, "Arroz").fill("10");
    const trigger = page.getByRole("button", { name: "Ver preliminar", exact: true });
    await trigger.focus();
    // Safari no enfoca (y desenfoca) un botón al hacer clic: el retorno del
    // foco es para quien usa teclado, así que en WebKit se abre con Enter.
    if (browserName === "webkit") await page.keyboard.press("Enter");
    else await trigger.click();
    const dialog = countUncountedDialog(page);
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Seguir contando", exact: true })).toBeFocused();
    // WebKit en macOS no lleva el Tab a los botones (preferencia del sistema) y
    // el aviso solo da la vuelta en los extremos: el ciclo Tab se prueba en
    // Chromium; foco inicial, Escape y retorno del foco, en todos.
    if (browserName === "webkit") test.info().annotations.push({ type: "omitido en WebKit", description: "ciclo Tab del aviso" });
    else await focusTrapCycles(dialog, "Seguir contando", "Ver preliminar de todos modos");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
  } finally {
    await seed.cleanup();
  }
});

test.afterAll(async () => { await db.$disconnect(); });