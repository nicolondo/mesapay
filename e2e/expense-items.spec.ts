// Gasto con VARIOS ÍTEMS de punta a punta, en el navegador: crear un gasto
// de 3 ítems con dos tarifas de IVA y retención, verlo en la lista con su
// detalle, editarlo quitando un ítem y exportarlo a Excel/PDF con el detalle
// por ítem. «Sugerir con IA» de la cuenta de un ítem es SIMULADO (la ruta se
// intercepta en el navegador; nunca llega a un modelo).
//
// Requiere la app y la base locales y aisladas (mesapay_*test|validation).
// GASTOS_ITEMS_SHOTS = carpeta donde dejar las capturas (opcional).
import { readCents } from "../src/lib/erp/ledgerCents";
import { test, expect, type Locator, type Page, type TestInfo } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { extractText } from "unpdf";
import ExcelJS from "exceljs";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const application = new URL(process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3300");
const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
test.skip(
  !["localhost", "127.0.0.1"].includes(application.hostname)
    || !["localhost", "127.0.0.1"].includes(database.hostname)
    || !/^\/mesapay_.*(?:test|validation)$/.test(database.pathname),
  "Requiere app y base locales aisladas",
);
test.setTimeout(180_000);
test.use({ actionTimeout: 15_000, navigationTimeout: 60_000 });
const SHOTS = process.env.GASTOS_ITEMS_SHOTS;
const db = new PrismaClient();
const tenants: string[] = [];

async function shot(page: Page, info: TestInfo, name: string) {
  const file = `${info.project.name}-${name}.png`;
  await page.screenshot({ path: info.outputPath(file), fullPage: false });
  if (SHOTS) {
    fs.mkdirSync(SHOTS, { recursive: true });
    fs.copyFileSync(info.outputPath(file), path.join(SHOTS, file));
  }
}

/** Nada se desborda a lo ancho (ni la página ni el diálogo). */
async function noHorizontalOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  expect(
    await page.evaluate(() =>
      [...document.querySelectorAll('[role="dialog"] *')].every((el) => {
        const r = el.getBoundingClientRect();
        return r.width === 0 || r.right <= innerWidth + 1;
      }),
    ),
  ).toBe(true);
}

/** Importes, fechas y etiquetas cortas no se parten en dos renglones. */
async function oneLine(locator: Locator) {
  const lines = await locator.evaluateAll((els) =>
    els.map((el) => {
      const lh = parseFloat(getComputedStyle(el).lineHeight) || 16;
      return Math.round(el.getBoundingClientRect().height / lh);
    }),
  );
  for (const n of lines) expect(n).toBeLessThanOrEqual(1);
}

async function fixture(page: Page, supplierName = "Refrigeración sintética") {
  const token = randomUUID();
  const password = `Items-local-${token}`;
  const restaurant = await db.restaurant.create({ data: {
    name: "Gastos con ítems de prueba", slug: `expense-items-${token}`, country: "CO",
    enabledModules: ["accounting", "purchasing"], purchaseIvaDeductible: true,
    kitchenPrintEnabled: false, barPrintEnabled: false, invoiceAutoPrint: false,
  } });
  tenants.push(restaurant.id);
  const user = await db.user.create({ data: {
    restaurantId: restaurant.id, role: "operator", name: "Administrador de prueba",
    email: `items-${token}@example.test`, passwordHash: await bcrypt.hash(password, 4),
  } });
  const supplier = await db.supplier.create({ data: {
    restaurantId: restaurant.id, name: supplierName, taxId: "901944469-1", taxIdType: "NIT", personType: "juridica",
  } });
  for (const concept of [
    { kind: "retefuente", name: "Servicios de prueba", rateBps: 400, base: "subtotal", accountCode: "236505" },
    { kind: "reteiva", name: "IVA de prueba", rateBps: 1500, base: "tax", accountCode: "236705" },
  ]) await db.retentionConcept.create({ data: { ...concept, restaurantId: restaurant.id, active: true, thresholdUvt: 0 } });
  await db.costCenter.createMany({ data: [{ restaurantId: restaurant.id, name: "Cocina" }, { restaurantId: restaurant.id, name: "Salón" }] });
  // Nada sale de la máquina; la IA de la cuenta responde un imitador local.
  await page.route(/^https?:\/\//, (route) =>
    ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname) ? route.fallback() : route.abort());
  await page.route("**/api/operator/expenses/account-suggest", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ choice: { code: "529505", reason: "Los volantes son publicidad." } }) }));
  await page.context().addCookies([{ name: "MESAPAY_LOCALE", value: "es", domain: application.hostname, path: "/" }]);
  const headers = { "x-real-ip": `127.13.${parseInt(token.slice(0, 2), 16)}.${parseInt(token.slice(2, 4), 16)}` };
  await page.setExtraHTTPHeaders(headers);
  const csrf = await (await page.request.get("/api/auth/csrf")).json();
  const login = await page.request.post("/api/auth/callback/credentials", {
    headers: { ...headers, "X-Auth-Return-Redirect": "1" },
    form: { csrfToken: csrf.csrfToken, email: user.email, password, callbackUrl: `${application.origin}/operator/contabilidad` },
  });
  expect(login.ok()).toBe(true);
  return { restaurant, supplier };
}

async function openList(page: Page) {
  const loaded = page.waitForResponse((r) => r.url().includes("/api/operator/expenses?") && r.request().method() === "GET");
  await page.goto("/operator/contabilidad?tab=expenses&month=2026-11");
  expect((await loaded).ok()).toBe(true);
}

test.afterEach(async () => {
  if (tenants.length) {
    await db.journalEntry.deleteMany({ where: { restaurantId: { in: tenants } } });
    await db.restaurant.deleteMany({ where: { id: { in: tenants } } });
    await db.platformEvent.deleteMany({ where: { restaurantId: { in: tenants } } });
  }
  tenants.splice(0);
});
test.afterAll(() => db.$disconnect());

test("3 ítems con IVA 19 % y 5 % y retención: guardar, lista con detalle, quitar un ítem y exportar", async ({ page }, info) => {
  const { restaurant, supplier } = await fixture(page);
  await openList(page);
  await page.getByRole("button", { name: "Nuevo gasto", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Nuevo gasto", exact: true });
  await expect(dialog).toBeVisible();

  // ── Un ítem: el formulario de siempre ──
  await dialog.getByRole("combobox", { name: /^Categoría/ }).fill("Mantenimiento local");
  await dialog.getByLabel(/^Fecha/).fill("2026-11-05");
  await dialog.getByRole("combobox", { name: /^Proveedor/ }).fill(supplier.name);
  await dialog.getByRole("option", { name: new RegExp(`^${supplier.name}`) }).click();
  // Con un proveedor con NIT la sección de impuestos se abre sola: el valor se llama «Subtotal».
  await dialog.getByRole("textbox", { name: /^(Monto|Subtotal)/ }).fill("600000");
  await expect(dialog.getByRole("button", { name: "Agregar ítem", exact: true })).toBeVisible();
  await expect(dialog.getByRole("combobox", { name: "Cuenta del gasto", exact: true })).toBeVisible();
  await noHorizontalOverflow(page);
  await shot(page, info, "1-un-item");

  // ── Agregar ítems ──
  await dialog.getByRole("button", { name: "Agregar ítem", exact: true }).click();
  const item = (n: number) => dialog.getByRole("listitem", { name: `Ítem ${n}`, exact: true });
  await expect(item(1)).toBeVisible();
  await expect(item(1).getByRole("textbox", { name: "Valor sin impuestos del ítem 1" })).toHaveValue(/600/);
  await item(1).getByRole("textbox", { name: "Qué es" }).fill("Repuesto nevera");
  await item(1).getByRole("combobox", { name: "Impuesto del ítem 1" }).selectOption({ label: "IVA 19%" });
  await item(1).getByRole("combobox", { name: "Centro de costos del ítem 1" }).selectOption({ label: "Cocina" });
  await item(2).getByRole("textbox", { name: "Qué es" }).fill("Volantes");
  await item(2).getByRole("textbox", { name: "Valor sin impuestos del ítem 2" }).fill("300000");
  await item(2).getByRole("combobox", { name: "Impuesto del ítem 2" }).selectOption({ label: "IVA 5%" });
  await item(2).getByRole("combobox", { name: "Centro de costos del ítem 2" }).selectOption({ label: "Salón" });
  // «Sugerir con IA» de la cuenta de ESE ítem (simulado).
  await item(2).getByRole("button", { name: "Sugerir con IA", exact: true }).click();
  await expect(item(2).getByRole("status")).toHaveText(/Los volantes son publicidad/);
  await expect(item(2).getByRole("combobox", { name: "Cuenta del gasto", exact: true })).toHaveValue(/529505/);
  await expect(item(1).getByRole("combobox", { name: "Cuenta del gasto", exact: true })).not.toHaveValue(/529505/);

  // Tercer ítem por «Duplicar» del primero, y le cambiamos lo suyo.
  await item(1).getByRole("button", { name: "Duplicar el ítem 1" }).click();
  await expect(item(3)).toBeVisible();
  // El duplicado quedó en 2.º lugar: se edita como «Mano de obra» sin valor para ver el error.
  await item(2).getByRole("textbox", { name: "Qué es" }).fill("Mano de obra");
  await item(2).getByRole("textbox", { name: "Valor sin impuestos del ítem 2" }).fill("");

  // Retenciones del documento (una retefuente y la reteIVA, sugeridas sobre el total).
  const taxes = dialog.getByRole("button", { name: /^Impuestos y retenciones/ });
  if ((await taxes.getAttribute("aria-expanded")) !== "true") await taxes.click();
  await expect(dialog.getByRole("textbox", { name: "Servicios de prueba", exact: true })).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Descuento sobre el total" })).toBeVisible();

  // Error de validación: el ítem sin valor no se guarda y se dice cuál.
  await dialog.getByRole("button", { name: "Guardar", exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveText("El ítem 2 no tiene valor.");
  await item(2).scrollIntoViewIfNeeded();
  await shot(page, info, "2-error-item-sin-valor");
  await item(2).getByRole("textbox", { name: "Valor sin impuestos del ítem 2" }).fill("100000");
  // Ítem 2 (mano de obra) con cuenta escrita a mano.
  const acc2 = item(2).getByRole("combobox", { name: "Cuenta del gasto", exact: true });
  await acc2.fill("514505");
  await page.getByRole("option", { name: /^514505/ }).first().click();

  // Totales en vivo: 600.000 + 100.000 al 19 % y 300.000 al 5 %.
  const totals = dialog.getByTestId("expense-items-totals");
  await expect(totals).toContainText("IVA (19 %)");
  await expect(totals).toContainText("IVA (5 %)");
  await expect(totals).toContainText(/133[.,]000/);
  await expect(totals).toContainText(/15[.,]000/);
  await oneLine(totals.locator("dd"));
  await noHorizontalOverflow(page);
  await item(1).scrollIntoViewIfNeeded();
  await shot(page, info, "3-tres-items");
  await totals.scrollIntoViewIfNeeded();
  await shot(page, info, "4-totales");
  await page.evaluate(() => document.documentElement.setAttribute("data-op-theme", "dark"));
  await shot(page, info, "5-totales-oscuro");
  await item(2).scrollIntoViewIfNeeded();
  await shot(page, info, "6-items-oscuro");
  await page.evaluate(() => document.documentElement.removeAttribute("data-op-theme"));

  await dialog.getByRole("checkbox", { name: "Ya está pagado", exact: true }).uncheck();
  const saved = page.waitForResponse((r) => r.url().endsWith("/api/operator/expenses") && r.request().method() === "POST");
  await dialog.getByRole("button", { name: "Guardar", exact: true }).click();
  const res = await saved;
  expect(res.status(), await res.text()).toBe(201);
  const { expense } = await res.json();
  const stored = await readCents(db.expense.findUniqueOrThrow({ where: { id: expense.id }, include: { lines: { orderBy: { position: "asc" } }, retentions: true } }));
  expect(stored.lines.map((l) => [l.description, l.baseCents, l.ivaPct, l.ivaCents, l.accountCode])).toEqual([
    ["Repuesto nevera", 60_000_000, 19, 11_400_000, null],
    ["Mano de obra", 10_000_000, 19, 1_900_000, "514505"],
    ["Volantes", 30_000_000, 5, 1_500_000, "529505"],
  ]);
  expect(stored).toMatchObject({ baseCents: 100_000_000, ivaCents: 14_800_000, amountCents: 100_000_000, retefuenteCents: 4_000_000, reteIvaCents: 2_220_000 });
  expect(stored.payableCents).toBe(100_000_000 + 14_800_000 - 4_000_000 - 2_220_000);

  // ── Lista: «3 ítems» y el detalle desplegable ──
  await expect(dialog).toHaveCount(0);
  const row = page.getByRole("listitem").filter({ hasText: "Mantenimiento local" }).first();
  await expect(row.getByRole("button", { name: /^3 ítems/ })).toBeVisible();
  await row.getByRole("button", { name: /^3 ítems/ }).click();
  const detail = row.getByTestId("expense-row-items");
  await expect(detail.getByRole("listitem")).toHaveCount(3);
  await expect(detail).toContainText("Volantes");
  await expect(detail).toContainText("529505");
  await oneLine(detail.locator("li > span:last-child"));
  await noHorizontalOverflow(page);
  await shot(page, info, "7-lista-desplegada");
  await page.evaluate(() => document.documentElement.setAttribute("data-op-theme", "dark"));
  await shot(page, info, "8-lista-oscuro");
  await page.evaluate(() => document.documentElement.removeAttribute("data-op-theme"));
  // Filtrar por la cuenta de un ítem que no es el principal lo encuentra.
  const filtered = await page.request.get("/api/operator/expenses?month=2026-11&account=529505");
  expect(((await filtered.json()) as { expenses: unknown[] }).expenses).toHaveLength(1);

  // ── Editar: quitar «Volantes» ──
  await row.getByRole("button", { name: /^Abrir el gasto/ }).click();
  const edit = page.getByRole("dialog");
  await expect(edit.getByRole("listitem", { name: "Ítem 3", exact: true })).toBeVisible();
  await edit.getByRole("button", { name: "Quitar el ítem 3" }).click();
  await expect(edit.getByRole("listitem", { name: "Ítem 3", exact: true })).toHaveCount(0);
  const patched = page.waitForResponse((r) => r.url().endsWith(`/api/operator/expenses/${expense.id}`) && r.request().method() === "PATCH");
  await edit.getByRole("button", { name: "Guardar", exact: true }).click();
  expect((await patched).status()).toBe(200);
  const after = await readCents(db.expense.findUniqueOrThrow({ where: { id: expense.id }, include: { lines: { orderBy: { position: "asc" } } } }));
  expect(after.lines.map((l) => l.description)).toEqual(["Repuesto nevera", "Mano de obra"]);
  expect(after).toMatchObject({ baseCents: 70_000_000, ivaCents: 13_300_000 });

  // ── Exportar: Excel y PDF con el detalle por ítem ──
  const xlsx = await page.request.get("/api/operator/accounting/export?book=expenses&month=2026-11&format=xlsx");
  expect(xlsx.status()).toBe(200);
  const xbuf = await xlsx.body();
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(xbuf as unknown as ArrayBuffer);
  expect(wb.worksheets.map((w) => w.name)).toContain("Detalle por ítem");
  const sheet = wb.getWorksheet("Detalle por ítem")!;
  const text = JSON.stringify(sheet.getSheetValues());
  expect(text).toContain("Repuesto nevera");
  expect(text).toContain("Mano de obra");
  expect(text).toContain("514505");
  const pdf = await page.request.get("/api/operator/accounting/export?book=expenses&month=2026-11&format=pdf");
  expect(pdf.status()).toBe(200);
  expect(pdf.headers()["content-type"]).toContain("pdf");
  if (SHOTS) {
    fs.writeFileSync(path.join(SHOTS, `${info.project.name}-gastos.xlsx`), xbuf);
    fs.writeFileSync(path.join(SHOTS, `${info.project.name}-gastos.pdf`), await pdf.body());
  }
  expect(restaurant.id).toBeTruthy();
});

test("varios ítems sin proveedor con NIT: el IVA de un ítem activa «Impuestos y retenciones» (retención sugerida, proveedor obligatorio)", async ({ page }, info) => {
  await fixture(page);
  await openList(page);
  await page.getByRole("button", { name: "Nuevo gasto", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Nuevo gasto", exact: true });
  await dialog.getByRole("combobox", { name: /^Categoría/ }).fill("Servicio técnico");
  await dialog.getByLabel(/^Fecha/).fill("2026-11-06");
  await dialog.getByRole("textbox", { name: /^Monto/ }).fill("600000");
  const taxes = dialog.getByRole("button", { name: /^Impuestos y retenciones/ });
  await expect(taxes).toHaveAttribute("aria-expanded", "false");
  await dialog.getByRole("button", { name: "Agregar ítem", exact: true }).click();
  const item = (n: number) => dialog.getByRole("listitem", { name: `Ítem ${n}`, exact: true });
  await item(2).getByRole("textbox", { name: "Valor sin impuestos del ítem 2" }).fill("300000");
  await expect(taxes).toHaveAttribute("aria-expanded", "false");
  // El IVA de un ítem es un impuesto del gasto: la sección se activa sola.
  await item(1).getByRole("combobox", { name: "Impuesto del ítem 1" }).selectOption({ label: "IVA 19%" });
  await expect(taxes).toHaveAttribute("aria-expanded", "true");
  await expect(taxes).toContainText(/Total a pagar/);
  await expect(dialog.getByRole("textbox", { name: "Servicios de prueba", exact: true })).toBeVisible();
  await expect(dialog.locator('label[for="expense-supplier"]')).toContainText("*");
  // Sin proveedor no se guarda, y se dice en el formulario sin ir al servidor.
  let posted = false;
  page.on("request", (r) => {
    if (r.url().endsWith("/api/operator/expenses") && r.method() === "POST") posted = true;
  });
  await dialog.getByRole("checkbox", { name: "Ya está pagado", exact: true }).uncheck();
  await dialog.getByRole("button", { name: "Guardar", exact: true }).click();
  await expect(dialog.getByRole("alert").filter({ hasText: /proveedor/i })).toBeVisible();
  expect(posted).toBe(false);
  await taxes.scrollIntoViewIfNeeded();
  await shot(page, info, "9-impuestos-activados");
});

test("un ítem con «IVA + consumo» muestra el IVA del documento y el consumo; los totales son un <dl> válido", async ({ page }) => {
  await fixture(page);
  await openList(page);
  await page.getByRole("button", { name: "Nuevo gasto", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Nuevo gasto", exact: true });
  await dialog.getByRole("combobox", { name: /^Categoría/ }).fill("Atención clientes");
  await dialog.getByRole("textbox", { name: /^Monto/ }).fill("100000");
  await dialog.getByRole("button", { name: "Agregar ítem", exact: true }).click();
  const item2 = dialog.getByRole("listitem", { name: "Ítem 2", exact: true });
  await item2.getByRole("textbox", { name: "Valor sin impuestos del ítem 2" }).fill("200000");
  await item2.getByRole("combobox", { name: "Impuesto del ítem 2" }).selectOption({ label: "IVA 19% + consumo" });
  // <dl> sólo con <div> de un nivel que agrupan <dt>/<dd> (sin <div> anidados).
  const totals = dialog.getByTestId("expense-items-totals");
  await expect(totals.locator(":scope > div > div")).toHaveCount(0);
  await expect(totals.locator(":scope > div > dt")).not.toHaveCount(0);
  await expect(item2.getByRole("textbox", { name: "IVA del documento para el ítem 2" })).toBeVisible();
  await expect(item2.getByRole("textbox", { name: "Impuesto al consumo del ítem 2" })).toBeVisible();
  await expect(item2.getByRole("textbox", { name: "Impuesto al consumo del ítem 2" })).toHaveValue(/16[.,]000/);
  // El descuento, con su botón %/valor al lado, tiene sitio para un importe (≥ 96 px).
  const disc = await item2.getByRole("textbox", { name: "Descuento del ítem 2" }).boundingBox();
  expect(disc!.width).toBeGreaterThanOrEqual(96);
});


async function checkFigures(page: Page) {
  const clipped = await page.evaluate(() => {
    const candidates = document.querySelectorAll('input[inputmode="decimal"], dd, .tabular-nums, .tabular, .mp-btn');
    return [...candidates].filter((el) => {
      if (!el.clientWidth || !el.getBoundingClientRect().height) return false;
      const value = el instanceof HTMLInputElement ? el.value : el.textContent;
      if (!value || !/\d{3},\d{3}/.test(value)) return false;
      if (el.scrollWidth > el.clientWidth + 1) return true;
      if (el instanceof HTMLInputElement || !/^\s*\$?\s*[\d,.]+\s*$/.test(value)) return false;
      const range = document.createRange();
      range.selectNodeContents(el);
      return new Set([...range.getClientRects()].map(r => Math.round(r.top))).size > 1;
    }).map((el) => [el.outerHTML.slice(0, 175), el.scrollWidth, el.clientWidth]);
  });
  expect(clipped).toEqual([]);
  await noHorizontalOverflow(page);
}

for (const width of [1280, 820, 390]) {
  test(`Nómina grande a ${width}px: crear, editar, cartera, exportar y pagar en dos abonos`, async ({ page, isMobile }, info) => {
    test.skip(isMobile !== (width === 390));
    await page.setViewportSize({ width, height: isMobile ? 844 : 920 });
    const press = async (el: Locator) => isMobile ? el.tap() : el.click();
    const { supplier } = await fixture(page, "Servicios de nómina");
    await openList(page);
    const dialog = page.getByRole("dialog");
    const save = dialog.getByRole("button", { name: "Guardar", exact: true });
    await press(page.getByRole("button", { name: "Nuevo gasto", exact: true }));
    await dialog.getByRole("combobox", { name: /^Categoría/ }).fill("Nómina");
    await dialog.getByLabel(/^Fecha/).fill("2026-11-05");
    const amount = dialog.getByRole("textbox", { name: /^(Monto|Subtotal)/ }).first();
    await amount.fill("38750000");
    await amount.scrollIntoViewIfNeeded();
    await shot(page, info, `nomina-${width}-formulario`);
    await amount.fill("100000000000.01");
    await press(save);
    await expect(dialog.getByRole("alert")).toContainText("100,000,000,000");
    await checkFigures(page);
    await amount.fill("38750000");
    await dialog.getByRole("combobox", { name: /^Proveedor/ }).fill(supplier.name);
    await press(dialog.getByRole("option", { name: new RegExp(`^${supplier.name}`) }));
    await press(dialog.getByRole("button", { name: "Agregar ítem", exact: true }));
    const item = (i: number) => dialog.getByRole("textbox", { name: `Valor sin impuestos del ítem ${i}` });
    await item(1).fill("25000000");
    await item(2).fill("13750000");
    await expect(dialog.getByTestId("expense-items-payable")).toContainText("37,200,000");
    await checkFigures(page);
    const cash = dialog.getByRole("checkbox", { name: "Ya está pagado", exact: true });
    if (await cash.isChecked()) await press(cash);
    const saved = page.waitForResponse((r) => r.url().endsWith("/api/operator/expenses") && r.request().method() === "POST");
    await press(save);
    const res = await saved;
    expect(res.status(), await res.text()).toBe(201);
    const { expense } = await res.json();
    expect(expense).toMatchObject({ amountCents: 3_875_000_000, payableCents: 3_720_000_000, retefuenteCents: 155_000_000 });
    const row = page.getByRole("button", { name: /^Abrir el gasto.*Nómina/ });
    await expect(row).toBeVisible();
    await press(page.getByRole("button", { name: /^2 ítems/ }));
    await oneLine(page.getByTestId("expense-row-items").locator("li > span:last-child"));
    await checkFigures(page);
    await page.getByTestId("expense-row-items").scrollIntoViewIfNeeded();
    await shot(page, info, `nomina-${width}-lista`);
    await press(row);
    await item(1).fill("24999999.99");
    await item(2).fill("13750000.01");
    await checkFigures(page);
    const edited = page.waitForResponse((r) => r.url().endsWith(`/expenses/${expense.id}`) && r.request().method() === "PATCH");
    await press(save);
    expect((await edited).status()).toBe(200);
    await expect(dialog).toHaveCount(0);

    const url = "/api/operator/accounting/export?book=expenses&month=2026-11&format=";
    const wb = new ExcelJS.Workbook();
    const excel = await (await page.request.get(url + "xlsx")).body();
    await wb.xlsx.load(excel as unknown as ArrayBuffer);
    expect(wb.worksheets[0].getSheetValues().flat()).toEqual(expect.arrayContaining([38_750_000, 37_200_000]));
    const pdf = await (await page.request.get(url + "pdf")).body();
    const { text } = await extractText(new Uint8Array(pdf), { mergePages: true });
    expect(text).toContain("38,750,000");
    expect(text).toContain("37,200,000");
    if (SHOTS) {
      fs.writeFileSync(path.join(SHOTS, `nomina-${width}.pdf`), pdf);
      fs.writeFileSync(path.join(SHOTS, `nomina-${width}.xlsx`), excel);
    }
    await page.goto("/operator/reportes/cartera?hasta=2026-11-30");
    await expect(page.getByText(/37,200,000/).first()).toBeVisible();
    await checkFigures(page);
    await shot(page, info, `nomina-${width}-cartera`);
    await page.goto(`/operator/compras/pagos?pagar=${supplier.id}`);
    await expect(dialog.locator("#pay-supplier-amount")).toHaveValue("37,200,000");
    await checkFigures(page);
    await shot(page, info, `nomina-${width}-comprobante`);
    await openList(page);
    for (const [amount, paidCents] of [["30000000", 3_000_000_000], ["7200000", 3_720_000_000]] as const) {
      await press(row);
      const payment = dialog.getByRole("textbox", { name: /^Monto pagado/ });
      await payment.fill(amount);
      await checkFigures(page);
      const paid = page.waitForResponse((r) => r.url().endsWith(`/expenses/${expense.id}/payments`));
      await press(dialog.getByRole("button", { name: "Registrar pago", exact: true }));
      const response = await paid;
      expect(response.status(), await response.text()).toBe(201);
      expect((await response.json()).expense.paidCents).toBe(paidCents);
      await expect(dialog).toHaveCount(0);
      await expect(row).toContainText(paidCents === 3_000_000_000 ? "7,200,000" : "Pagado");
      await checkFigures(page);
    }

    // La cifra más ancha (centavos incluidos) no debe cortarse al reabrir o pagar.
    const limit = await page.request.post("/api/operator/expenses", { data: {
      category: "Límite", supplierId: supplier.id, date: "2026-11-06T17:00:00.000Z",
      lines: [{ subtotalCents: 9_999_999_999_998 }, { subtotalCents: 1 }],
    } });
    expect(limit.status(), await limit.text()).toBe(201);
    await openList(page);
    const longRow = page.getByRole("button", { name: /^Abrir el gasto.*Límite/ });
    await expect(longRow).toContainText("99,999,999,999.99");
    await checkFigures(page);
    await press(longRow);
    await expect(item(1)).toHaveValue("99,999,999,999.98");
    await expect(dialog.getByRole("textbox", { name: /^Monto pagado/ })).toHaveValue("99,999,999,999.99");
    await checkFigures(page);
    await page.goto(`/operator/compras/pagos?pagar=${supplier.id}`);
    await expect(dialog.locator("#pay-supplier-amount")).toHaveValue("99,999,999,999.99");
    await checkFigures(page);
    await shot(page, info, `limite-${width}-comprobante`);
    await page.goto("/operator/reportes/cartera?hasta=2026-11-30");
    await expect(page.getByText(/(?:99,999,999,999|100,037,199,999)\.99/).first()).toBeVisible();
    await checkFigures(page);
    await shot(page, info, `limite-${width}-cartera`);
    await page.goto(`/operator/reportes/cartera/proveedor/${supplier.id}?hasta=2026-11-30`);
    await expect(page.getByText(/99,999,999,999\.99/).filter({ visible: true }).first()).toBeVisible();
    await shot(page, info, `limite-${width}-extracto`);
    await checkFigures(page);
    const largeExcel = await (await page.request.get(url + "xlsx")).body();
    const largeBook = new ExcelJS.Workbook();
    await largeBook.xlsx.load(largeExcel as unknown as ArrayBuffer);
    expect(largeBook.worksheets[0].getSheetValues().flat()).toContain(99_999_999_999.99);
    const valueCells: ExcelJS.Cell[] = [];
    largeBook.worksheets[0].eachRow(row => row.eachCell(cell => {
      if (cell.value === 99_999_999_999.99) valueCells.push(cell);
    }));
    for (const cell of valueCells) {
      expect(cell.numFmt).toContain("#,##0.00");
      expect(cell.worksheet.getColumn(cell.col).width).toBeGreaterThanOrEqual(20);
    }
    const largePdf = await (await page.request.get(url + "pdf")).body();
    const largeText = await extractText(new Uint8Array(largePdf), { mergePages: true });
    expect(largeText.text).toContain("99,999,999,999.99");
    if (SHOTS) {
      fs.writeFileSync(path.join(SHOTS, `limite-${width}.pdf`), largePdf);
      fs.writeFileSync(path.join(SHOTS, `limite-${width}.xlsx`), largeExcel);
    }
    const { expense: bigExpense } = await limit.json();
    const paid = await page.request.post(`/api/operator/expenses/${bigExpense.id}/payments`, { data: {
      amountCents: 9_999_999_999_999, accountCode: "110505",
    } });
    expect(paid.status(), await paid.text()).toBe(201);
    const { voucher } = await paid.json();
    await page.goto("/operator/compras/pagos");
    await expect(page.getByText(/99,999,999,999.99/).filter({ visible: true }).first()).toBeVisible();
    await shot(page, info, `limite-${width}-pagos`);
    await checkFigures(page);
    await page.goto(`/operator/compras/pagos/${voucher.id}`);
    await expect(page.getByText(/99,999,999,999.99/).first()).toBeVisible();
    await shot(page, info, `limite-${width}-egreso`);
    await checkFigures(page);
  });
}

for (const [lang, createLabel, category, amount, saveLabel, error] of [
  ["en", "New expense", "Category", "Amount", "Save", "The expense exceeds"],
  ["pt", "Nova despesa", "Categoria", "Valor", "Salvar", "A despesa ultrapassa"],
] as const) {
  test(`mensaje localizado del límite de gasto (${lang})`, async ({ page, isMobile }) => {
    await fixture(page);
    await page.context().addCookies([{ name: "MESAPAY_LOCALE", value: lang, domain: application.hostname, path: "/" }]);
    await openList(page);
    const press = async (el: Locator) => isMobile ? el.tap() : el.click();
    await press(page.getByRole("button", { name: createLabel, exact: true }));
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("combobox", { name: new RegExp(`^${category}`) }).fill("Nómina");
    await dialog.getByRole("textbox", { name: new RegExp(`^${amount}`) }).first().fill("100000000000.01");
    await press(dialog.getByRole("button", { name: saveLabel, exact: true }));
    const alert = dialog.getByRole("alert");
    await expect(alert).toContainText(error);
    await expect(alert).toContainText("100,000,000,000");
    await checkFigures(page);
  });
}
