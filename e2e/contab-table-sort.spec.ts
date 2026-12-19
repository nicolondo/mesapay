// Contabilidad: ordenar las 8 listas tocando sus encabezados (escritorio) o
// con «Ordenar por» (celular).
//
// Corre con la configuración normal del proyecto (`npx playwright test`):
//   PLAYWRIGHT_BASE_URL=http://127.0.0.1:<puerto> DATABASE_URL=<base local
//   mesapay_*_test|validation> npx playwright test e2e/contab-table-sort.spec.ts
// Sin app y base locales aisladas, se salta. Capturas: en la carpeta de
// resultados de cada prueba, o en CONTAB_SHOTS_DIR si se define.
import { test, expect, type Locator, type Page, type TestInfo } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

const application = new URL(process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3300");
const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
test.skip(
  !["localhost", "127.0.0.1"].includes(application.hostname) ||
    !["localhost", "127.0.0.1"].includes(database.hostname) ||
    !/^\/mesapay_.*(?:test|validation)$/.test(database.pathname),
  "Requiere app y base locales aisladas",
);
test.setTimeout(180_000);
test.use({ actionTimeout: 20_000, navigationTimeout: 90_000 });

const es = JSON.parse(readFileSync("messages/es.json", "utf8")) as Record<string, Record<string, string>>;
const L = { ...es.opErp!, dif: es.opDiferidos!, comp: es.opComprobantes! } as Record<string, string> & {
  dif: Record<string, string>;
  comp: Record<string, string>;
};
const MONTH = "2026-10";
const ENTRIES = 60; // más de una tanda de 50: «Cargar más» con orden activo

const db = new PrismaClient();
const tenants: string[] = [];

function shotPath(info: TestInfo, name: string) {
  const file = `${name}-${info.project.name === "desktop" ? "1280x800" : "390x844"}.png`;
  const dir = process.env.CONTAB_SHOTS_DIR;
  if (!dir) return info.outputPath(file);
  mkdirSync(dir, { recursive: true });
  return path.join(dir, file);
}

/** Comercio con datos realistas para las 8 listas; devuelve credenciales. */
async function seed() {
  const token = randomUUID();
  const restaurant = await db.restaurant.create({
    data: {
      name: "Contabilidad orden QA",
      slug: `contab-sort-${token}`,
      country: "CO",
      enabledModules: ["accounting"],
      businessDayCutoffHour: 0,
      kitchenPrintEnabled: false,
      barPrintEnabled: false,
      invoiceAutoPrint: false,
    },
  });
  tenants.push(restaurant.id);
  const restaurantId = restaurant.id;
  const password = `Contab-${token}`;
  const user = await db.user.create({
    data: {
      restaurantId,
      role: "operator",
      name: "Contadora QA",
      email: `contab-sort-${token}@example.test`,
      passwordHash: await bcrypt.hash(password, 4),
    },
  });

  // Gastos: proveedores con tildes, totales en decenas de miles con empates.
  const sup = async (name: string) => (await db.supplier.create({ data: { restaurantId, name } })).id;
  const optica = await sup("Óptica del Norte");
  const obras = await sup("obras Civiles SAS");
  const zeta = await sup("Zeta Distribuciones");
  const expenses: Array<[number, string, string, string | null, number]> = [
    [1, "2026-10-01", "Arriendo del local", optica, 3_850_000],
    [2, "2026-10-02", "Energía eléctrica", obras, 45_000],
    [3, "2026-10-03", "Mantenimiento de cocina", zeta, 45_000],
    [4, "2026-10-04", "Útiles de aseo", null, 12_500],
    [5, "2026-10-05", "Publicidad en redes", obras, 245_900],
    [6, "2026-10-06", "Gas natural", zeta, 98_300],
  ];
  await db.expense.createMany({
    data: expenses.map(([number, date, category, supplierId, pesos]) => ({
      restaurantId, recurring: false, number, date: new Date(`${date}T15:00:00Z`), category, supplierId,
      amountCents: pesos * 100, payableCents: pesos * 100, paidCents: pesos * 100,
    })),
  });

  // Plan: el PUC lo completa la app; una cuenta HUÉRFANA (su madre «5999» no existe).
  await db.ledgerAccount.create({
    data: { restaurantId, code: "599905", name: "Ajustes huérfanos de prueba", type: "gasto", nature: "debito", level: 6, parentCode: "5999", postable: true, active: true },
  });
  const caja = await db.ledgerAccount.create({
    data: { restaurantId, code: "110505", name: "Caja general", type: "activo", nature: "debito", level: 6, parentCode: "1105", postable: true, active: true },
  });
  const gasto = await db.ledgerAccount.create({
    data: { restaurantId, code: "519595", name: "Otros gastos diversos", type: "gasto", nature: "debito", level: 6, parentCode: "5195", postable: true, active: true },
  });

  // Comprobantes: 60 en el mes, totales con empates, terceros con tildes, varios orígenes.
  const thirds = ["Óptica del Norte", "obras Civiles SAS", "Ñame del Caribe", null];
  const sources = ["manual", "sale", "expense"];
  for (let i = 0; i < ENTRIES; i++) {
    const amount = (25_000 + (i % 6) * 12_500) * 100;
    await db.journalEntry.create({
      data: {
        restaurantId,
        date: new Date(Date.UTC(2026, 9, 1 + (i % 28), 14)),
        voucherNumber: i % 7 === 0 ? null : i + 1,
        source: sources[i % 3]!,
        memo: `${i % 2 ? "Pago de café" : "Operación diaria"} nº ${i + 1}`,
        thirdPartyName: thirds[i % 4],
        status: "posted",
        lines: {
          create: [
            { accountId: gasto.id, accountCode: "519595", debitCents: amount, creditCents: 0 },
            { accountId: caja.id, accountCode: "110505", debitCents: 0, creditCents: amount },
          ],
        },
      },
    });
  }

  // Presupuesto del mes (montos distintos y un centro de costos).
  const cocina = await db.costCenter.create({ data: { restaurantId, name: "Cocina" } });
  await db.budget.createMany({
    data: [
      { restaurantId, year: 2026, month: 10, accountCode: "513505", monthlyCents: 1_250_000_00 },
      { restaurantId, year: 2026, month: 10, accountCode: "519595", monthlyCents: 380_000_00, costCenterId: cocina.id },
      { restaurantId, year: 2026, month: 10, accountCode: "513535", monthlyCents: 95_000_00 },
    ],
  });

  // Bancos: movimientos pendientes con importes positivos y negativos.
  await db.bankStatementLine.createMany({
    data: [
      { restaurantId, date: new Date("2026-10-05T00:00:00Z"), description: "Transferencia de Óptica del Norte", amountCents: 1_450_000_00, status: "pending", importBatch: "qa" },
      { restaurantId, date: new Date("2026-10-07T00:00:00Z"), description: "Pago de nómina quincenal", amountCents: -3_820_500_00, status: "pending", importBatch: "qa" },
      { restaurantId, date: new Date("2026-10-07T00:00:00Z"), description: "Comisión bancaria", amountCents: -12_900_00, status: "pending", importBatch: "qa" },
      { restaurantId, date: new Date("2026-10-09T00:00:00Z"), description: "Abono datáfono", amountCents: 845_300_00, status: "pending", importBatch: "qa" },
    ],
  });

  // Activos fijos.
  const asset = (name: string, code: string, pesos: number, months: number, date: string) => ({
    restaurantId, name, code, purchaseDate: new Date(date), purchaseCents: pesos * 100, salvageCents: 0,
    usefulLifeMonths: months, assetAccountCode: "152405", depreciationAccountCode: "159205", expenseAccountCode: "516005", active: true,
  });
  await db.fixedAsset.createMany({
    data: [
      asset("Horno de convección", "AF-001", 18_500_000, 120, "2025-01-15"),
      asset("Nevera industrial", "AF-002", 9_850_000, 96, "2025-06-01"),
      asset("Datáfono y caja", "AF-003", 1_250_000, 36, "2026-02-01"),
    ],
  });

  // Diferidos (gasto e ingreso).
  const deferred = (name: string, kind: "expense" | "income", pesos: number, months: number, start: string) => ({
    restaurantId, name, kind, totalCents: pesos * 100, startDate: new Date(start), months,
    sourceAccountCode: "110505", deferralAccountCode: kind === "expense" ? "170505" : "270505",
    targetAccountCode: kind === "expense" ? "519595" : "413505",
  });
  await db.deferredItem.createMany({
    data: [
      deferred("Póliza todo riesgo anual", "expense", 4_800_000, 12, "2026-01-01"),
      deferred("Anticipo evento de diciembre", "income", 2_350_000, 3, "2026-09-01"),
      deferred("Licencia de software", "expense", 1_200_000, 24, "2026-03-01"),
    ],
  });

  // PYG por categoría: ventas pagadas del mes en categorías con tildes.
  const table = await db.table.create({ data: { restaurantId, number: 7, qrToken: `contab-${token}` } });
  const cats = [
    ["bebidas", "Bebidas", 18_500],
    ["ordenes", "Órdenes especiales", 64_900],
    ["platos", "Platos fuertes", 42_000],
    ["postres", "postres", 18_500],
  ] as const;
  for (const [slug, label, price] of cats) {
    const category = await db.category.create({ data: { restaurantId, slug, label, sortOrder: 1 } });
    const item = await db.menuItem.create({ data: { restaurantId, categoryId: category.id, name: label, priceCents: price * 100, sortOrder: 1 } });
    const order = await db.order.create({
      data: {
        restaurantId, tableId: table.id, shortCode: `PNL-${slug}-${token.slice(0, 6)}`, status: "paid",
        subtotalCents: price * 300, totalCents: price * 300, paidAt: new Date("2026-10-15T20:00:00Z"),
      },
    });
    await db.orderItem.create({
      data: { orderId: order.id, menuItemId: item.id, qty: 3, nameSnapshot: label, priceCentsSnapshot: price * 100 },
    });
  }
  return { email: user.email!, password };
}

async function login(page: Page, email: string, password: string) {
  await page.route(/^https?:\/\//, (route) =>
    ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname) ? route.fallback() : route.abort(),
  );
  await page.context().addCookies([{ name: "MESAPAY_LOCALE", value: "es", domain: application.hostname, path: "/" }]);
  const ip = `127.21.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
  await page.setExtraHTTPHeaders({ "x-real-ip": ip });
  const csrf = await (await page.request.get("/api/auth/csrf")).json();
  const res = await page.request.post("/api/auth/callback/credentials", {
    headers: { "x-real-ip": ip, "X-Auth-Return-Redirect": "1" },
    form: { csrfToken: csrf.csrfToken, email, password, callbackUrl: `${application.origin}/operator/contabilidad` },
  });
  expect(res.ok()).toBe(true);
}

/**
 * URL con la que «Exportar» › Excel pide el archivo (lleva los filtros y el
 * orden de la lista). Espera la descarga para no dejar el menú a medias.
 */
async function exportUrl(page: Page, path: string): Promise<string> {
  const X = es.accountingExport!;
  const request = page.waitForRequest((r) => r.url().includes(path));
  await page.getByRole("button", { name: X.export!, exact: true }).first().click();
  const download = page.waitForEvent("download");
  await page.getByRole("menuitem", { name: X.excel! }).click();
  const url = (await request).url();
  await download;
  return url;
}

/** Borde derecho del TEXTO de un elemento (no de su caja). */
async function textRight(el: Locator) {
  return el.evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return range.getBoundingClientRect().right;
  });
}

/**
 * Ordena por una columna numérica (dos toques: descendente) y comprueba que
 * el texto del encabezado termina donde terminan los valores de la columna.
 */
async function sortNumericColumn(page: Page, scope: Locator, label: string, info: TestInfo, name: string) {
  const th = scope.locator("th").filter({ has: page.locator(`button span:text-is("${label}")`) }).first();
  await expect(th).toBeVisible();
  const button = th.getByRole("button");
  await button.click();
  await expect(th).toHaveAttribute("aria-sort", "ascending");
  await button.click();
  await expect(th).toHaveAttribute("aria-sort", "descending");
  const col = await th.evaluate((cell) => (cell as HTMLTableCellElement).cellIndex);
  // Por índice de celda (algunas filas empiezan con un <th scope="row">).
  const cell = scope.locator("tbody tr").first().locator(":scope > th, :scope > td").nth(col);
  const headerRight = await textRight(th.locator(`button span:text-is("${label}")`));
  const valueRight = await textRight(cell);
  expect(Math.abs(headerRight - valueRight)).toBeLessThanOrEqual(6);
  // Encabezado arriba y valores debajo, a la vista en la captura.
  await th.evaluate((el) => el.scrollIntoView({ block: "start" }));
  await page.evaluate(() => window.scrollBy(0, -120));
  await page.screenshot({ path: shotPath(info, name) });
}

/**
 * Selector del celular: visible, sin texto cortado, solo con las columnas
 * dadas y (si hay) debajo del título de su tabla. Elige `pick` y captura.
 */
async function mobileSelector(page: Page, info: TestInfo, name: string, opts: { columns: string[]; pick: string; below?: Locator }) {
  const group = page.getByRole("group", { name: /^Ordenar por/ }).first();
  await expect(group).toBeVisible();
  const select = group.getByRole("combobox");
  const options = await select.locator("option").allTextContents();
  expect(options).toEqual([L.sortColumnDefault, ...opts.columns]);
  if (opts.below) {
    const [g, title] = [await group.boundingBox(), await opts.below.boundingBox()];
    expect(g!.y).toBeGreaterThan(title!.y);
  }
  // Sin cortes: el texto más largo cabe en el ancho útil del selector.
  const fits = await select.evaluate((el) => {
    const sel = el as HTMLSelectElement;
    const style = getComputedStyle(sel);
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const widest = Math.max(...Array.from(sel.options).map((o) => ctx.measureText(o.text).width));
    const room = sel.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    return { widest, room };
  });
  expect(fits.widest).toBeLessThanOrEqual(fits.room);
  await select.selectOption({ label: opts.pick });
  await expect(group).toContainText("Ascendente");
  await group.getByRole("button").click();
  await expect(group).toContainText("Descendente");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  // Selector arriba (bajo la cabecera fija de la app) y las filas ordenadas debajo.
  await group.evaluate((el) => el.scrollIntoView({ block: "start" }));
  await page.evaluate(() => window.scrollBy(0, -140));
  await page.screenshot({ path: shotPath(info, name) });
}

test.afterAll(async () => {
  if (tenants.length) {
    await db.journalEntry.deleteMany({ where: { restaurantId: { in: tenants } } });
    await db.platformEvent.deleteMany({ where: { restaurantId: { in: tenants } } });
    await db.restaurant.deleteMany({ where: { id: { in: tenants } } });
  }
  tenants.splice(0);
  await db.$disconnect();
});

test("escritorio: las 8 listas ordenan y cada encabezado numérico queda sobre sus valores", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "Encabezados de escritorio");
  await page.setViewportSize({ width: 1280, height: 800 });
  const { email, password } = await seed();
  await login(page, email, password);

  // 1. Gastos (lista en grid): «Total a pagar» a la derecha, sobre los importes.
  await page.goto("/operator/contabilidad?tab=expenses&fechas=todas");
  const header = page.locator('#gastos-lista li[role="group"]');
  const total = header.getByRole("button", { name: `Ordenar por ${L.expColTotal}` });
  await total.click();
  await expect(page).toHaveURL(/sort=total&dir=asc/);
  await header.getByRole("button", { name: new RegExp(`^${L.expColTotal}: orden ascendente`) }).click();
  await expect(page).toHaveURL(/sort=total&dir=desc/);
  const firstRowTotal = page.locator("#gastos-lista li .mp-exp-row").first().locator("> span").nth(4);
  await expect(firstRowTotal).toContainText(/3[.,]850[.,]000/);
  const hRight = await textRight(header.getByRole("button", { name: new RegExp(`^${L.expColTotal}:`) }).locator(`span:text-is("${L.expColTotal}")`));
  expect(Math.abs(hRight - (await textRight(firstRowTotal)))).toBeLessThanOrEqual(6);
  expect(await exportUrl(page, "/api/operator/accounting/export?")).toContain("sort=total&dir=desc");
  await page.screenshot({ path: shotPath(info, "1-gastos-total-desc") });

  // 2. PYG por categoría (tabla de #693 con colgroup/tfoot).
  await page.goto(`/operator/contabilidad?tab=pnl&month=${MONTH}`);
  const pnl = page.locator(`section:has(> div > span:text-is("${L.pnlSalesByCategory}"))`);
  await expect(pnl.locator("tfoot")).toBeVisible();
  await sortNumericColumn(page, pnl, L.catColSales, info, "2-pyg-ventas-desc");
  await expect(pnl.locator("tbody tr").first()).toContainText("Órdenes especiales");

  // 3. Plan de cuentas (árbol): barra «Ordenar por»; la huérfana no desaparece.
  await page.goto("/operator/contabilidad?tab=chart");
  const chartBar = page.locator('[role="group"][aria-labelledby="chart-sort-label"]');
  await expect(page.getByText("Ajustes huérfanos de prueba")).toBeVisible();
  await chartBar.getByRole("button", { name: `Ordenar por ${L.chartNameLabel}` }).click();
  await expect(page.getByText("Ajustes huérfanos de prueba")).toBeVisible();
  await page.screenshot({ path: shotPath(info, "3-plan-cuentas-nombre") });

  // 4. Comprobantes: total desc, «Cargar más» sin repetidos, filtro y exportación conservan el orden.
  await page.goto(`/operator/contabilidad/comprobantes?desde=${MONTH}-01&hasta=${MONTH}-31`);
  const book = page.locator(".report-table");
  await sortNumericColumn(page, book, L.comp.colTotal!, info, "4-comprobantes-total-desc");
  await expect(page).toHaveURL(/sort=total&dir=desc/);
  await page.getByRole("button", { name: L.comp.loadMore! }).click();
  await expect(book.locator("tbody tr")).toHaveCount(ENTRIES);
  const vouchers = await book.locator("tbody tr td:first-child").allTextContents();
  const numbered = vouchers.filter((v) => /\d/.test(v));
  expect(new Set(numbered).size).toBe(numbered.length);
  expect(await exportUrl(page, "/api/operator/accounting/entries/export?")).toContain("sort=total&dir=desc");
  await page.getByPlaceholder(L.comp.searchPlaceholder!).fill("café");
  await page.getByRole("button", { name: L.comp.filter!, exact: true }).click();
  await expect(page).toHaveURL(/q=caf.*sort=total&dir=desc|sort=total&dir=desc.*q=caf/);
  await expect(book.locator("th[aria-sort=descending]")).toHaveCount(1);

  // 5. Bancos.
  await page.goto("/operator/contabilidad?tab=bancos");
  await sortNumericColumn(page, page.locator("table").first(), L.bankColAmount, info, "5-bancos-importe-desc");

  // 6. Diferidos.
  await page.goto("/operator/contabilidad/diferidos");
  await sortNumericColumn(page, page.locator(".report-table"), L.dif.colBalance!, info, "6-diferidos-saldo-desc");

  // 7. Activos.
  await page.goto("/operator/contabilidad?tab=activos");
  await sortNumericColumn(page, page.locator(".report-table"), L.assetColBook, info, "7-activos-libros-desc");
  await expect(page.locator(".report-table tbody tr").first()).toContainText("Horno de convección");

  // 8. Presupuesto.
  await page.goto(`/operator/contabilidad?tab=presupuesto&month=${MONTH}`);
  await sortNumericColumn(page, page.locator("table").first(), L.budgetColBudget, info, "8-presupuesto-desc");
});

test("B1: una URL con `dir` inválido carga la lista en vez de romperse", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "Una vez basta");
  const { email, password } = await seed();
  await login(page, email, password);
  for (const url of [
    `/operator/contabilidad/comprobantes?desde=${MONTH}-01&hasta=${MONTH}-31&sort=total&dir=invalid`,
    `/operator/contabilidad/comprobantes?desde=${MONTH}-01&hasta=${MONTH}-31&sort=&dir=`,
    "/operator/contabilidad?tab=expenses&fechas=todas&sort=date&dir=UP",
  ]) {
    const res = await page.goto(url);
    expect(res?.status()).toBe(200);
    await expect(page.getByText(/Ocurrió un error|Something went wrong|Application error/i)).toHaveCount(0);
  }
  const api = await page.request.get(`/api/operator/accounting/entries?desde=${MONTH}-01&hasta=${MONTH}-31&sort=date&dir=`);
  expect(api.status()).toBe(200);
  const exp = await page.request.get("/api/operator/expenses?fechas=todas&sort=total&dir=invalid");
  expect(exp.status()).toBe(200);
});

test("celular: «Ordenar por» bajo el título, sin cortes y solo con columnas visibles, en las 8 listas", async ({ page }, info) => {
  test.skip(info.project.name !== "mobile", "Selector del celular");
  const { email, password } = await seed();
  await login(page, email, password);

  await page.goto("/operator/contabilidad?tab=expenses&fechas=todas");
  await mobileSelector(page, info, "1-gastos-selector", {
    columns: [L.expColNumber, L.expColDate, L.expColSupplier, L.expColCategory, L.expColTotal, L.expColStatus],
    pick: L.expColTotal,
  });
  await expect(page).toHaveURL(/sort=total&dir=desc/);

  await page.goto(`/operator/contabilidad?tab=pnl&month=${MONTH}`);
  await mobileSelector(page, info, "2-pyg-selector", {
    // Sin CMV atribuido no hay columnas de costo ni margen: no se ofrecen.
    columns: [L.catColCategory, L.catColSales],
    pick: L.catColSales,
    below: page.getByText(L.pnlSalesByCategory, { exact: true }),
  });

  await page.goto("/operator/contabilidad?tab=chart");
  await mobileSelector(page, info, "3-plan-cuentas-selector", {
    // «Tipo» no se ve en el celular.
    columns: [L.chartCodeLabel, L.chartNameLabel],
    pick: L.chartNameLabel,
  });
  await expect(page.getByText("Ajustes huérfanos de prueba")).toBeVisible();

  await page.goto(`/operator/contabilidad/comprobantes?desde=${MONTH}-01&hasta=${MONTH}-31`);
  await mobileSelector(page, info, "4-comprobantes-selector", {
    columns: [L.comp.colDate!, L.comp.colNumber!, L.comp.colThirdParty!, L.comp.colMemo!, L.comp.colSource!, L.comp.colTotal!],
    pick: L.comp.colTotal!,
  });

  await page.goto("/operator/contabilidad?tab=bancos");
  await mobileSelector(page, info, "5-bancos-selector", {
    columns: [L.bankColDate, L.bankColDescription, L.bankColAmount],
    pick: L.bankColAmount,
    below: page.getByText(/movimientos pendientes/),
  });

  await page.goto("/operator/contabilidad/diferidos");
  await mobileSelector(page, info, "6-diferidos-selector", {
    columns: [L.dif.colName!, L.dif.colKind!, L.dif.colTotal!, L.dif.colAmortized!, L.dif.colBalance!, L.dif.colMonths!, L.dif.colStatus!],
    pick: L.dif.colBalance!,
  });

  await page.goto("/operator/contabilidad?tab=activos");
  await mobileSelector(page, info, "7-activos-selector", {
    columns: [L.assetColCode, L.assetColName, L.assetColPurchase, L.assetColDepreciated, L.assetColBook, L.assetColLife, L.assetColStatus],
    pick: L.assetColBook,
  });

  await page.goto(`/operator/contabilidad?tab=presupuesto&month=${MONTH}`);
  await mobileSelector(page, info, "8-presupuesto-selector", {
    columns: [L.budgetColAccount, L.budgetColCenter, L.budgetColBudget, L.budgetColActual, L.budgetColVariance, L.budgetColPct],
    pick: L.budgetColBudget,
    below: page.getByText(/^Ejecución de /),
  });
});
