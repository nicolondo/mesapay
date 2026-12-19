import { test, expect, type Page } from "@playwright/test";
import { advancePastUncountedIfNeeded } from "./countSheetHelpers";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";

// El conteo definitivo solo pide recontar lo que lo necesita: lo que tuvo
// diferencia, lo que no se contó y lo que tuvo movimientos desde que se abrió
// el conteo. Lo que cuadró queda confirmado del preliminar.
const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
test.skip(
  !["127.0.0.1", "localhost"].includes(database.hostname)
    || !/^\/mesapay_.*validation$/.test(database.pathname)
    || !/^http:\/\/localhost:/.test(process.env.PLAYWRIGHT_BASE_URL ?? ""),
  "An isolated local app and validation database are required",
);
const db = new PrismaClient();
const quantity = (page: Page, name: string) => page.getByLabel(`Conteo de ${name}`, { exact: true });
const rows = (page: Page) => page.locator("[data-count-row]");
const row = (page: Page, name: string) => rows(page).filter({ has: page.getByText(name, { exact: true }) });

test("the definitive count asks to recount only differences, uncounted and moved items", async ({ page }, testInfo) => {
  test.setTimeout(150_000);
  page.on("dialog", (dialog) => dialog.accept());
  await page.route(/^https?:\/\//, (route) => ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  const token = randomUUID();
  const password = `Definitive-${token}`;
  const restaurant = await db.restaurant.create({ data: { name: "Definitivo QA", slug: `definitive-${token}`, enabledModules: ["inventory"] } });
  const user = await db.user.create({ data: { email: `definitive-${token}@example.test`, passwordHash: await bcrypt.hash(password, 10), role: "operator", restaurantId: restaurant.id } });
  const seed = [["Arroz", 10_000], ["Azúcar", 4000], ["Café", 3000], ["Harina", 6000], ["Leche", 8000], ["Sal", 2000]] as const;
  const ingredients = Object.fromEntries(await Promise.all(seed.map(async ([name, qty], index) => [name, await db.ingredient.create({ data: {
    restaurantId: restaurant.id, name, measureKind: "count", barcode: `DEF-${index}`,
    stockLevel: { create: { restaurantId: restaurant.id, qtyBase: qty, totalValueCents: qty * 10 } },
  } })] as const)));
  const balances = async () => Object.fromEntries(await Promise.all(seed.map(async ([name]) => [name, (await db.stockLevel.findUniqueOrThrow({ where: { ingredientId: ingredients[name].id } })).qtyBase])));
  try {
    await Promise.all([page.waitForResponse((response) => response.url().endsWith("/api/auth/session") && response.ok()), page.goto("/signin")]);
    await page.getByLabel("Correo", { exact: true }).fill(user.email);
    await page.getByLabel("Contraseña", { exact: true }).fill(password);
    await page.locator('button[type="submit"]').click();
    await page.waitForURL((url) => url.pathname === "/operator");
    await page.goto("/operator/inventario?tab=conteos");
    await page.getByRole("button", { name: "Nuevo conteo", exact: true }).click();
    await page.getByRole("button", { name: "Crear conteo", exact: true }).click();
    const scanner = page.getByLabel("Escanear código de barras", { exact: true });
    await expect(scanner).toBeFocused();

    // Primer conteo: Arroz, Azúcar y Leche cuadran; Café tiene faltante; Harina queda sin contar; Sal cuadra.
    for (const [name, value] of [["Arroz", "10"], ["Azúcar", "4"], ["Café", "2"], ["Leche", "8"], ["Sal", "2"]]) await quantity(page, name).fill(value);
    await page.getByRole("button", { name: "Ver preliminar", exact: true }).click();
    await advancePastUncountedIfNeeded(page, "Ver preliminar de todos modos");
    await expect(page.getByRole("button", { name: "Iniciar conteo definitivo", exact: true })).toBeVisible();
    await expect(page.getByText(/solo tendrás que recontar lo que tuvo diferencia/)).toBeVisible();

    // Entre el preliminar y el definitivo: Leche se vende (saldo distinto) y a Sal le entra y sale lo mismo (saldo igual, pero se movió).
    const now = Date.now();
    await db.stockLevel.update({ where: { ingredientId: ingredients.Leche.id }, data: { qtyBase: 7000, totalValueCents: 70_000 } });
    await db.stockMovement.create({ data: { restaurantId: restaurant.id, ingredientId: ingredients.Leche.id, kind: "sale_consumption", qtyBase: -1000, valueCents: -10_000, createdAt: new Date(now) } });
    await db.stockMovement.create({ data: { restaurantId: restaurant.id, ingredientId: ingredients.Sal.id, kind: "adjust_in", qtyBase: 500, valueCents: 5000, createdAt: new Date(now) } });
    await db.stockMovement.create({ data: { restaurantId: restaurant.id, ingredientId: ingredients.Sal.id, kind: "adjust_out", qtyBase: -500, valueCents: -5000, createdAt: new Date(now + 1) } });

    await page.getByRole("button", { name: "Iniciar conteo definitivo", exact: true }).click();
    await advancePastUncountedIfNeeded(page, "Iniciar conteo definitivo");
    await expect(scanner).toBeFocused();
    // Por recontar: Café (diferencia), Harina (sin contar), Leche y Sal (movimientos). Confirmados: Arroz y Azúcar.
    await expect(page.getByRole("heading", { name: "Por recontar 4", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Con diferencia 1", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Sin contar 1", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Con movimientos 2", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Confirmados 2", exact: true })).toBeVisible();
    await expect(row(page, "Café")).toContainText("Con diferencia");
    await expect(row(page, "Harina")).toContainText("Sin contar");
    await expect(row(page, "Leche")).toContainText("Con movimientos");
    await expect(row(page, "Sal")).toContainText("Con movimientos");
    for (const name of ["Café", "Harina", "Leche", "Sal"]) await expect(quantity(page, name)).toHaveValue("");
    const confirmedGroup = page.getByRole("button", { name: /^Confirmados del preliminar 2/ });
    await expect(confirmedGroup).toHaveAttribute("aria-expanded", "false");
    await expect(rows(page)).toHaveCount(4);
    expect(await db.stockCountItem.findFirstOrThrow({ where: { ingredientId: ingredients.Arroz.id } })).toMatchObject({ countedQty: 10_000, preliminaryQty: 10_000, finalExpectedQty: 10_000 });
    expect(await db.stockCountItem.findFirstOrThrow({ where: { ingredientId: ingredients.Leche.id } })).toMatchObject({ countedQty: null, preliminaryQty: 8000, finalExpectedQty: 7000 });
    await page.screenshot({ path: testInfo.outputPath("01-definitivo-por-recontar.png") });

    // El filtro por motivo deja ver solo lo que tuvo movimientos.
    await page.getByRole("button", { name: "Con movimientos 2", exact: true }).click();
    await expect(rows(page)).toHaveCount(2);
    await page.getByRole("button", { name: "Con movimientos 2", exact: true }).click();

    // Escanear un confirmado (aunque el grupo esté plegado) lo recuenta sobre lo
    // arrastrado: sube arriba con su cantidad seleccionada, sin sumarle otra.
    await scanner.focus();
    await page.keyboard.type("DEF-1");
    await page.keyboard.press("Enter");
    await expect(quantity(page, "Azúcar")).toBeFocused();
    await expect(quantity(page, "Azúcar")).toHaveValue("4");
    expect(await quantity(page, "Azúcar").evaluate((element: HTMLInputElement) => [element.selectionStart, element.selectionEnd])).toEqual([0, 1]);
    await page.keyboard.type("3");
    await page.keyboard.press("Enter");
    await expect(scanner).toBeFocused();
    await expect(quantity(page, "Azúcar")).toHaveValue("3");
    await expect(page.getByLabel("Cantidad 2 de Azúcar", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Confirmados del preliminar 1/ })).toBeVisible();
    // Abrir los confirmados: ya tienen su cantidad y se pueden corregir.
    await page.getByRole("button", { name: /^Confirmados del preliminar 1/ }).click();
    await expect(quantity(page, "Arroz")).toHaveValue("10");
    await expect(row(page, "Arroz")).toContainText("Confirmado");

    // Recuento de lo pendiente.
    for (const [name, value] of [["Café", "2"], ["Harina", "6"], ["Leche", "7"], ["Sal", "2"]]) await quantity(page, name).fill(value);
    await page.getByRole("button", { name: "Revisar ajuste definitivo", exact: true }).click();
    await expect(page.getByRole("button", { name: "Confirmar y ajustar inventario", exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("02-revision-final.png") });
    await page.getByRole("button", { name: "Confirmar y ajustar inventario", exact: true }).click();
    const count = await db.stockCount.findFirstOrThrow({ where: { restaurantId: restaurant.id } });
    await expect.poll(async () => (await db.stockCount.findUniqueOrThrow({ where: { id: count.id } })).status).toBe("closed");
    // Solo dos ajustes: el faltante real de Café y la corrección de Azúcar. Lo confirmado (Arroz) no se toca.
    expect(await balances()).toEqual({ Arroz: 10_000, "Azúcar": 3000, "Café": 2000, Harina: 6000, Leche: 7000, Sal: 2000 });
    const adjustments = await db.stockMovement.findMany({ where: { stockCountId: count.id }, orderBy: { qtyBase: "asc" } });
    expect(adjustments.map((movement) => [movement.ingredientId, movement.qtyBase])).toEqual([[ingredients.Azúcar.id, -1000], [ingredients.Café.id, -1000]]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  } finally {
    await db.auditEvent.deleteMany({ where: { restaurantId: restaurant.id } });
    await db.restaurant.delete({ where: { id: restaurant.id } });
    await db.user.deleteMany({ where: { id: user.id } });
  }
});

test("«Recontar todo» clears the confirmed items and asks to count everything again", async ({ page }) => {
  test.setTimeout(120_000);
  page.on("dialog", (dialog) => dialog.accept());
  await page.route(/^https?:\/\//, (route) => ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  const token = randomUUID();
  const password = `RecountAll-${token}`;
  const restaurant = await db.restaurant.create({ data: { name: "Recontar todo QA", slug: `recount-all-${token}`, enabledModules: ["inventory"] } });
  const user = await db.user.create({ data: { email: `recount-all-${token}@example.test`, passwordHash: await bcrypt.hash(password, 10), role: "operator", restaurantId: restaurant.id } });
  for (const [name, qty] of [["Arroz", 10_000], ["Café", 3000]] as const) {
    await db.ingredient.create({ data: { restaurantId: restaurant.id, name, measureKind: "count", stockLevel: { create: { restaurantId: restaurant.id, qtyBase: qty, totalValueCents: qty } } } });
  }
  try {
    await Promise.all([page.waitForResponse((response) => response.url().endsWith("/api/auth/session") && response.ok()), page.goto("/signin")]);
    await page.getByLabel("Correo", { exact: true }).fill(user.email);
    await page.getByLabel("Contraseña", { exact: true }).fill(password);
    await page.locator('button[type="submit"]').click();
    await page.waitForURL((url) => url.pathname === "/operator");
    await page.goto("/operator/inventario?tab=conteos");
    await page.getByRole("button", { name: "Nuevo conteo", exact: true }).click();
    await page.getByRole("button", { name: "Crear conteo", exact: true }).click();
    await quantity(page, "Arroz").fill("10");
    await quantity(page, "Café").fill("2");
    await page.getByRole("button", { name: "Ver preliminar", exact: true }).click();
    await page.getByRole("button", { name: "Iniciar conteo definitivo", exact: true }).click();
    await expect(page.getByRole("button", { name: "Confirmados 1", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Recontar todo", exact: true }).click();
    await expect(page.getByRole("button", { name: "Confirmados 0", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Por recontar 2", exact: true })).toBeVisible();
    await expect(quantity(page, "Arroz")).toHaveValue("");
    await expect(page.getByRole("button", { name: "Revisar ajuste definitivo", exact: true })).toBeDisabled();
    expect(await db.stockCountItem.count({ where: { count: { restaurantId: restaurant.id }, countedQty: { not: null } } })).toBe(0);
    expect(await db.stockMovement.count({ where: { restaurantId: restaurant.id } })).toBe(0);
  } finally {
    await db.restaurant.delete({ where: { id: restaurant.id } });
    await db.user.deleteMany({ where: { id: user.id } });
  }
});

// ── Escribir en una fila del definitivo sin que salte ──
// Queja del dueño: en el definitivo, al escribir un número en la cantidad, el
// foco saltaba a la fila de abajo. La fila pasaba de «Por recontar» a «Ya
// recontados» con la primera cifra y React montaba otro campo.

/** Lleva un conteo al definitivo: Cebolla (diferencia), los quesos sin
 * parmesano y Tomate quedan por recontar; Queso parmesano queda confirmado.
 * Después Tomate trae una cantidad guardada (sin haberse tocado en este
 * dispositivo), así que abre en «Ya recontados». */
async function openDefinitive(page: Page, prefix: string, options?: { initialOnly?: boolean }) {
  page.on("dialog", (dialog) => dialog.accept());
  await page.route(/^https?:\/\//, (route) => ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  const token = randomUUID();
  const password = `${prefix}-${token}`;
  const restaurant = await db.restaurant.create({ data: { name: `${prefix} QA`, slug: `${prefix}-${token}`, enabledModules: ["inventory"] } });
  const user = await db.user.create({ data: { email: `${prefix}-${token}@example.test`, passwordHash: await bcrypt.hash(password, 10), role: "operator", restaurantId: restaurant.id } });
  const seed = [["Cebolla", 1000], ["Queso costeño", 5000], ["Queso crema", 2000], ["Queso mozzarella", 4000], ["Queso parmesano", 3000], ["Tomate", 6000]] as const;
  const ingredients = Object.fromEntries(await Promise.all(seed.map(async ([name, qty]) => [name, await db.ingredient.create({ data: {
    restaurantId: restaurant.id, name, measureKind: "count",
    stockLevel: { create: { restaurantId: restaurant.id, qtyBase: qty, totalValueCents: qty * 10 } },
  } })] as const)));
  const cleanup = async () => {
    await db.auditEvent.deleteMany({ where: { restaurantId: restaurant.id } });
    await db.restaurant.delete({ where: { id: restaurant.id } });
    await db.user.deleteMany({ where: { id: user.id } });
  };
  try {
    await Promise.all([page.waitForResponse((response) => response.url().endsWith("/api/auth/session") && response.ok()), page.goto("/signin")]);
    await page.getByLabel("Correo", { exact: true }).fill(user.email);
    await page.getByLabel("Contraseña", { exact: true }).fill(password);
    await page.locator('button[type="submit"]').click();
    await page.waitForURL((url) => url.pathname === "/operator");
    await page.goto("/operator/inventario?tab=conteos");
    await page.getByRole("button", { name: "Nuevo conteo", exact: true }).click();
    await page.getByRole("button", { name: "Crear conteo", exact: true }).click();
    if (options?.initialOnly) {
      await expect(page.getByLabel("Escanear código de barras", { exact: true })).toBeFocused();
      return { cleanup, counted: async () => null };
    }
    await quantity(page, "Cebolla").fill("2");
    await quantity(page, "Queso parmesano").fill("3");
    await page.getByRole("button", { name: "Ver preliminar", exact: true }).click();
    await advancePastUncountedIfNeeded(page, "Ver preliminar de todos modos");
    await page.getByRole("button", { name: "Iniciar conteo definitivo", exact: true }).click();
    await advancePastUncountedIfNeeded(page, "Iniciar conteo definitivo");
    await expect(page.getByRole("heading", { name: "Por recontar 5", exact: true })).toBeVisible();
    const count = await db.stockCount.findFirstOrThrow({ where: { restaurantId: restaurant.id } });
    await db.stockCountItem.updateMany({ where: { countId: count.id, ingredientId: ingredients.Tomate.id }, data: { countedQty: 6000, countedParts: [6000] } });
    await page.reload();
    await page.locator("#inv-panel-counts").getByRole("button", { name: /Abrir el conteo|6 insumos/ }).filter({ visible: true }).first().click();
    await expect(page.getByLabel("Escanear código de barras", { exact: true })).toBeFocused();
    await expect(page.getByRole("heading", { name: "Por recontar 4", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Ya recontados 1", exact: true })).toBeVisible();
    const counted = async (name: keyof typeof ingredients) => (await db.stockCountItem.findFirstOrThrow({ where: { countId: count.id, ingredientId: ingredients[name].id } })).countedQty;
    return { cleanup, counted };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

// En macOS «Fin» no mueve el cursor de un campo: se pone al final a mano.
const caretAtEnd = (page: Page, name: string) => quantity(page, name).evaluate((input: HTMLInputElement) => input.setSelectionRange(input.value.length, input.value.length));

/** Dónde está la fila del campo: su grupo y su altura en pantalla. */
const placeOf = (page: Page, label: string) => page.getByLabel(label, { exact: true }).evaluate((input) => {
  const rowElement = input.closest("[data-count-row]")!;
  return { group: rowElement.closest("section")?.getAttribute("aria-label") ?? null, top: Math.round(rowElement.getBoundingClientRect().top) };
});

/**
 * Teclea tecla por tecla (como un dedo en el celular) y, tras CADA tecla,
 * exige que el foco siga en el campo de ese mismo insumo, con lo acumulado, y
 * que la fila no haya cambiado de grupo ni de sitio.
 */
async function typeKeepingFocus(page: Page, label: string, keys: string[], values: string[], step: (index: number) => Promise<void> = async () => {}) {
  const field = page.getByLabel(label, { exact: true });
  await expect(field).toBeFocused();
  const start = await placeOf(page, label);
  for (const [index, key] of keys.entries()) {
    if (key.length === 1) await page.keyboard.type(key, { delay: 40 });
    else await page.keyboard.press(key, { delay: 40 });
    await page.waitForTimeout(120);
    const now = await page.evaluate(() => {
      const active = document.activeElement as HTMLInputElement | null;
      return { label: active?.getAttribute("aria-label") ?? null, value: active?.value ?? null, caret: active?.selectionStart ?? null };
    });
    expect(now, `tras la tecla ${index + 1} («${key}»)`).toEqual({ label, value: values[index], caret: values[index].length });
    expect(await placeOf(page, label), `fila tras la tecla ${index + 1} («${key}»)`).toEqual(start);
    await step(index);
  }
}

// ── La ayuda de arriba se cierra antes de que el dedo esté sobre una fila ──
const hintToggle = (page: Page) => page.getByRole("button", { name: "Cómo funciona esta etapa", exact: true });
/** Toque real en celular (tap) y clic de ratón en escritorio. */
const press = async (locator: ReturnType<Page["locator"]>) => (test.info().project.use.hasTouch ? locator.tap() : locator.click());
/** Anota cada clic que llega a la página, para detectar un toque que cae en otro control. */
const recordClicks = (page: Page) => page.evaluate(() => {
  const win = window as unknown as { __clicks?: string[] };
  win.__clicks = [];
  document.addEventListener("click", (event) => {
    const target = event.target as Element;
    const control = target.closest("button, input, select, a");
    win.__clicks!.push(control ? `${control.tagName}:${control.getAttribute("aria-label") ?? control.textContent?.trim() ?? ""}` : target.tagName);
  }, true);
});
const clicks = (page: Page) => page.evaluate(() => (window as unknown as { __clicks?: string[] }).__clicks ?? []);
/** El campo se ve entero entre la barra fija y el pie. */
async function expectFieldUncovered(page: Page, name: string) {
  const box = await quantity(page, name).evaluate((input) => {
    const sticky = document.querySelector(".mp-tally__sticky")!.getBoundingClientRect();
    const foot = document.querySelector(".mp-tally__foot")!.getBoundingClientRect();
    const field = input.getBoundingClientRect();
    return { top: field.top, bottom: field.bottom, stickyBottom: sticky.bottom, footTop: foot.top, viewport: window.innerHeight };
  });
  expect(box.top, "el campo no queda bajo la barra fija").toBeGreaterThanOrEqual(box.stickyBottom - 1);
  expect(box.bottom, "el campo no queda bajo el pie").toBeLessThanOrEqual(Math.min(box.footTop, box.viewport) + 1);
}

/** Toca la cantidad con la ayuda abierta: se cierra, el campo queda enfocado y a la vista, y al teclear nada se mueve. */
async function tapQuantityWithHintOpen(page: Page, name: string, shot?: string) {
  await expect(hintToggle(page)).toHaveAttribute("aria-expanded", "true");
  await recordClicks(page);
  await press(quantity(page, name));
  await expect(quantity(page, name)).toBeFocused();
  await expect(hintToggle(page)).toHaveAttribute("aria-expanded", "false");
  await expectFieldUncovered(page, name);
  // El clic del toque llega al mismo campo: no cae en otra fila ni en un botón.
  test.info().annotations.push({ type: "clics del toque", description: JSON.stringify(await clicks(page)) });
  expect(await clicks(page)).toEqual([`INPUT:Conteo de ${name}`]);
  if (shot) {
    await page.waitForTimeout(250); // el borde de foco entra con una transición de 0,14 s
    await page.screenshot({ path: test.info().outputPath(shot) });
  }
  await typeKeepingFocus(page, `Conteo de ${name}`, ["1", "2", "5"], ["1", "12", "125"]);
}

test("tapping a quantity with the stage help open closes it first, keeps the field in view and typing never moves the row", async ({ page }) => {
  test.setTimeout(150_000);
  const { cleanup, counted } = await openDefinitive(page, "foco-ayuda");
  try {
    // (a) Hoja recién abierta: la ayuda está abierta.
    await expect(hintToggle(page)).toHaveAttribute("aria-expanded", "true");
    await page.screenshot({ path: test.info().outputPath("v2-a-hoja-con-ayuda.png") });
    // (b) Arriba del todo: tocar la primera fila de «Por recontar».
    await tapQuantityWithHintOpen(page, "Cebolla", "v2-b-tras-tocar-cantidad.png");
    await page.keyboard.press("Enter");
    await expect(quantity(page, "Cebolla")).toHaveValue("125");

    // El botón de la ayuda la vuelve a abrir y se queda abierta.
    await press(hintToggle(page));
    await expect(hintToggle(page)).toHaveAttribute("aria-expanded", "true");
    await page.waitForTimeout(300);
    await expect(hintToggle(page)).toHaveAttribute("aria-expanded", "true");

    // Con la lista desplazada: la fila tocada no se mueve al cerrarse la ayuda
    // (si el desplazamiento alcanza para compensarla) y el campo sigue a la vista.
    const region = page.getByRole("region", { name: "Detalle del conteo", exact: true });
    const scrolled = await region.evaluate((element) => { element.scrollTop = element.scrollHeight; return element.scrollTop; });
    const hintHeight = await hintToggle(page).evaluate(() => {
      const box = [...document.querySelectorAll(".mp-tally__body > div")].find((element) => element.textContent?.includes("Por recontar»"));
      return box?.getBoundingClientRect().height ?? 0;
    });
    const before = await placeOf(page, "Conteo de Queso mozzarella");
    await expect(hintToggle(page)).toHaveAttribute("aria-expanded", "true");
    await press(quantity(page, "Queso mozzarella"));
    await expect(quantity(page, "Queso mozzarella")).toBeFocused();
    await expect(hintToggle(page)).toHaveAttribute("aria-expanded", "false");
    await expectFieldUncovered(page, "Queso mozzarella");
    // ±1 px: el desplazamiento es entero y la fila puede caer en medio píxel.
    const compensated = scrolled >= hintHeight + 8;
    test.info().annotations.push({ type: "compensación", description: `scroll ${scrolled}px, ayuda ${Math.round(hintHeight)}px, comprobada: ${compensated}` });
    if (compensated) expect(Math.abs((await placeOf(page, "Conteo de Queso mozzarella")).top - before.top)).toBeLessThanOrEqual(1);
    await typeKeepingFocus(page, "Conteo de Queso mozzarella", ["4"], ["4"]);
    await page.keyboard.press("Enter");

    await page.getByRole("button", { name: "Guardar borrador", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "Borrador guardado." })).toBeVisible();
    expect(await counted("Cebolla")).toBe(125_000);
    expect(await counted("Queso mozzarella")).toBe(4000);
  } finally {
    await cleanup();
  }
});

// ── Bordes del cierre aplazado de la ayuda ──
/** Toque o clic que enfoca la cantidad pero NO genera clic en la lista: se suelta fuera (sobre el título). */
async function pressWithoutClick(page: Page, name: string) {
  const field = await quantity(page, name).boundingBox();
  const title = await page.getByRole("heading", { name: "Conteo físico", exact: true }).boundingBox();
  await page.mouse.move(field!.x + field!.width / 2, field!.y + field!.height / 2);
  await page.mouse.down();
  await page.mouse.move(title!.x + 10, title!.y + title!.height / 2, { steps: 3 });
  await page.mouse.up();
  await expect(quantity(page, name)).toBeFocused();
}

/** Anota la altura de la fila en el momento en que aparece cada cifra en el campo. */
const watchDigits = (page: Page, name: string) => quantity(page, name).evaluate((input) => {
  const win = window as unknown as { __tops: number[] };
  win.__tops = [];
  input.addEventListener("input", () => win.__tops.push(Math.round(input.closest("[data-count-row]")!.getBoundingClientRect().top)));
});

/**
 * La ayuda nunca se cierra DESPUÉS de la primera cifra: la fila está a la misma
 * altura cuando aparece cada cifra y sigue ahí un segundo después.
 */
async function expectNoShiftAfterFirstDigit(page: Page, name: string, value: string) {
  await page.waitForTimeout(1000);
  await expect(quantity(page, name)).toBeFocused();
  await expect(quantity(page, name)).toHaveValue(value);
  const tops = await page.evaluate(() => (window as unknown as { __tops: number[] }).__tops);
  const now = (await placeOf(page, `Conteo de ${name}`)).top;
  expect(tops.length).toBe(value.length);
  expect(tops.map((top) => Math.abs(top - now) <= 1), `alturas al aparecer cada cifra ${JSON.stringify(tops)} y ahora ${now}`).toEqual(tops.map(() => true));
  await expect(hintToggle(page)).toHaveAttribute("aria-expanded", "false");
}

test("a pending help close is cancelled when the help changes another way, so reopening it with (i) keeps it open", async ({ page }) => {
  test.setTimeout(120_000);
  const { cleanup } = await openDefinitive(page, "ayuda-n1");
  try {
    await expect(hintToggle(page)).toHaveAttribute("aria-expanded", "true");
    // Toque que enfoca Cebolla sin clic: el cierre queda aplazado.
    await pressWithoutClick(page, "Cebolla");
    // Antes de 700 ms la ayuda se cierra por otra vía (escribir en el buscador)…
    await page.getByLabel("Buscar insumo en el conteo…", { exact: true }).focus();
    await page.keyboard.type("Q");
    await expect(hintToggle(page)).toHaveAttribute("aria-expanded", "false");
    // …y se vuelve a abrir con (i): debe quedarse abierta.
    await hintToggle(page).click();
    await expect(hintToggle(page)).toHaveAttribute("aria-expanded", "true");
    await page.waitForTimeout(1000);
    await expect(hintToggle(page)).toHaveAttribute("aria-expanded", "true");
  } finally {
    await cleanup();
  }
});

test("after a drag without click, focusing a quantity with Tab closes the help at once, never while typing", async ({ page }) => {
  test.setTimeout(120_000);
  const { cleanup } = await openDefinitive(page, "ayuda-n2a");
  try {
    await expect(hintToggle(page)).toHaveAttribute("aria-expanded", "true");
    // Arrastre en la lista (seleccionar texto) que se suelta fuera: pointerup sin clic.
    const text = await page.getByText("Queso crema", { exact: true }).boundingBox();
    const title = await page.getByRole("heading", { name: "Conteo físico", exact: true }).boundingBox();
    await page.mouse.move(text!.x + 4, text!.y + text!.height / 2);
    await page.mouse.down();
    await page.mouse.move(title!.x + 10, title!.y + title!.height / 2, { steps: 3 });
    await page.mouse.up();
    // Enseguida, Tab desde el botón anterior hasta la cantidad de Cebolla.
    await page.getByRole("button", { name: "Cerrar", exact: true }).focus();
    await page.keyboard.press("Tab");
    // Con teclado la ayuda se cierra ya, antes de la primera cifra (lectura inmediata, sin esperar).
    expect(await hintToggle(page).getAttribute("aria-expanded")).toBe("false");
    await expect(quantity(page, "Cebolla")).toBeFocused();
    await watchDigits(page, "Cebolla");
    await page.keyboard.type("125", { delay: 60 });
    await expectNoShiftAfterFirstDigit(page, "Cebolla", "125");
  } finally {
    await cleanup();
  }
});

test("a tap that focuses a quantity without a click and is followed by typing at once never closes the help between digits", async ({ page }) => {
  test.setTimeout(120_000);
  const { cleanup } = await openDefinitive(page, "ayuda-n2b");
  try {
    await expect(hintToggle(page)).toHaveAttribute("aria-expanded", "true");
    await pressWithoutClick(page, "Cebolla");
    await watchDigits(page, "Cebolla");
    await page.keyboard.type("125", { delay: 60 });
    await expectNoShiftAfterFirstDigit(page, "Cebolla", "125");
    // Otra vez con la ayuda abierta: cifra y Enter antes del respaldo. Al pulsar
    // Enter la ayuda ya está cerrada (se cerró con la cifra), no después.
    await hintToggle(page).click();
    await expect(hintToggle(page)).toHaveAttribute("aria-expanded", "true");
    await pressWithoutClick(page, "Queso costeño");
    await page.keyboard.type("7");
    await page.keyboard.press("Enter");
    expect(await hintToggle(page).getAttribute("aria-expanded")).toBe("false");
    await expect(page.getByLabel("Escanear código de barras", { exact: true })).toBeFocused();
    await page.waitForTimeout(1000);
    await expect(hintToggle(page)).toHaveAttribute("aria-expanded", "false");
    await expect(quantity(page, "Queso costeño")).toHaveValue("7");
  } finally {
    await cleanup();
  }
});

test("in the initial count, tapping a quantity with the help open also closes it first and typing never moves the row", async ({ page }) => {
  test.setTimeout(120_000);
  const { cleanup } = await openDefinitive(page, "foco-ayuda-inicial", { initialOnly: true });
  try {
    await tapQuantityWithHintOpen(page, "Cebolla");
    await page.keyboard.press("Enter");
    await expect(quantity(page, "Cebolla")).toHaveValue("125");
    await expect(quantity(page, "Queso costeño")).toHaveValue("");
  } finally {
    await cleanup();
  }
});

test("searching in the definitive count and typing a quantity keeps the focus on that item", async ({ page }, testInfo) => {
  test.setTimeout(150_000);
  if (page.viewportSize()!.width > 1000) await page.setViewportSize({ width: 1280, height: 800 });
  const { cleanup, counted } = await openDefinitive(page, "foco-buscador");
  try {
    const search = page.getByLabel("Buscar insumo en el conteo…", { exact: true });
    await expect(hintToggle(page)).toHaveAttribute("aria-expanded", "true");
    await press(search);
    await page.keyboard.type("Queso", { delay: 30 });
    // Escribir en el buscador (barra fija, encima de la ayuda) ya la cierra.
    await expect(hintToggle(page)).toHaveAttribute("aria-expanded", "false");
    await expect(rows(page)).toHaveCount(4);
    await press(quantity(page, "Queso costeño"));
    await typeKeepingFocus(page, "Conteo de Queso costeño", ["1", "2", "5"], ["1", "12", "125"], async (index) => {
      if (index === 1) await page.screenshot({ path: testInfo.outputPath("v2-c-buscador-escribiendo-12.png") });
    });
    await expect(quantity(page, "Queso crema")).toHaveValue("");
    await page.keyboard.press("Enter");
    await expect(page.getByLabel("Escanear código de barras", { exact: true })).toBeFocused();
    await expect(quantity(page, "Queso costeño")).toHaveValue("125");
    await expect(quantity(page, "Queso crema")).toHaveValue("");
    await expect(quantity(page, "Queso mozzarella")).toHaveValue("");
    // Soltada la fila, sube a «Contados recientemente», como siempre.
    expect((await placeOf(page, "Conteo de Queso costeño")).group).toBe("Contados recientemente");
    await page.screenshot({ path: testInfo.outputPath("v2-d-buscador-tras-enter.png") });

    // Un confirmado del preliminar que se recuenta tampoco salta.
    await quantity(page, "Queso parmesano").click();
    await caretAtEnd(page, "Queso parmesano");
    await typeKeepingFocus(page, "Conteo de Queso parmesano", ["Backspace", "4"], ["", "4"]);
    await page.keyboard.press("Enter");
    await expect(quantity(page, "Queso parmesano")).toHaveValue("4");

    await page.getByRole("button", { name: "Guardar borrador", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "Borrador guardado." })).toBeVisible();
    expect(await counted("Queso costeño")).toBe(125_000);
    expect(await counted("Queso crema")).toBeNull();
    expect(await counted("Queso mozzarella")).toBeNull();
    expect(await counted("Queso parmesano")).toBe(4000);
  } finally {
    await cleanup();
  }
});

test("typing, erasing and retyping in the definitive count without search keeps the row and its focus", async ({ page }) => {
  test.setTimeout(150_000);
  const { cleanup, counted } = await openDefinitive(page, "foco-sin-buscador");
  try {
    // Primera fila de «Por recontar»: cifras, decimal, borrar hasta vacío y otra vez.
    await quantity(page, "Cebolla").click();
    expect((await placeOf(page, "Conteo de Cebolla")).group).toBe("Por recontar");
    await typeKeepingFocus(
      page, "Conteo de Cebolla",
      ["1", "2", ",", "5", "Backspace", "Backspace", "Backspace", "Backspace", "7"],
      // La coma decimal se escribe como punto (igual que antes de este arreglo).
      ["1", "12", "12.", "12.5", "12.", "12", "1", "", "7"],
    );
    await expect(quantity(page, "Queso costeño")).toHaveValue("");

    // Tocar otra fila suelta Cebolla: sube a recientes y el foco queda donde se tocó.
    // «Ya recontados»: borrar Tomate lo deja pendiente, pero no salta mientras se edita.
    await quantity(page, "Tomate").click();
    await expect(quantity(page, "Tomate")).toBeFocused();
    await expect(quantity(page, "Cebolla")).toHaveValue("7");
    expect((await placeOf(page, "Conteo de Cebolla")).group).toBe("Contados recientemente");
    expect((await placeOf(page, "Conteo de Tomate")).group).toBe("Ya recontados");
    await caretAtEnd(page, "Tomate");
    await typeKeepingFocus(page, "Conteo de Tomate", ["Backspace", "9"], ["", "9"]);
    await page.keyboard.press("Enter");
    await expect(page.getByLabel("Escanear código de barras", { exact: true })).toBeFocused();
    await expect(quantity(page, "Tomate")).toHaveValue("9");

    // Con el filtro por motivo «Sin contar» activo, tampoco.
    await page.getByRole("button", { name: /^Sin contar \d+$/ }).click();
    await quantity(page, "Queso crema").click();
    await typeKeepingFocus(page, "Conteo de Queso crema", ["3", "0"], ["3", "30"]);
    await page.keyboard.press("Enter");
    await expect(quantity(page, "Queso crema")).toHaveValue("30");
    await expect(quantity(page, "Queso mozzarella")).toHaveValue("");

    await page.getByRole("button", { name: "Guardar borrador", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "Borrador guardado." })).toBeVisible();
    expect(await counted("Cebolla")).toBe(7000);
    expect(await counted("Tomate")).toBe(9000);
    expect(await counted("Queso crema")).toBe(30_000);
    expect(await counted("Queso costeño")).toBeNull();
    expect(await counted("Queso mozzarella")).toBeNull();
  } finally {
    await cleanup();
  }
});

test.afterAll(() => db.$disconnect());
