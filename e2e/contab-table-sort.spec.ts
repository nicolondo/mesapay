import { test, expect, type Locator, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import path from "node:path";
import fs from "node:fs";

const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
test.skip(
  !["127.0.0.1", "localhost"].includes(database.hostname) ||
    database.pathname !== "/mesapay_contaborden_validation" ||
    !/^http:\/\/localhost:/.test(process.env.PLAYWRIGHT_BASE_URL ?? ""),
  "Isolated local app and mesapay_contaborden_validation required",
);

const db = new PrismaClient();
const SHOT_DIR =
  "/private/tmp/claude-501/-Users-nicolas-Documents-APPS-MESAPAY/cfb00752-6d82-4c78-aa03-d048f1179049/scratchpad/contab-orden/v2";

async function loginOperator(page: Page, email: string, password: string) {
  await page.route(/^https?:\/\//, (route) =>
    ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort(),
  );
  await page.goto("/signin");
  await page.getByLabel("Correo", { exact: true }).fill(email);
  await page.getByLabel("Contraseña", { exact: true }).fill(password);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((url) => url.pathname === "/operator");
}

function shot(testInfo: { project: { name: string } }, name: string) {
  const vp = testInfo.project.name === "mobile" ? "390" : "1280";
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  return path.join(SHOT_DIR, `${name}-${vp}.png`);
}

async function seedJournalEntry(
  restaurantId: string,
  accounts: { cajaId: string; gastoId: string },
  date: string,
  memo: string,
  voucher: number,
  thirdParty: string,
) {
  await db.journalEntry.create({
    data: {
      restaurantId,
      date: new Date(`${date}T12:00:00.000Z`),
      voucherNumber: voucher,
      source: "manual",
      memo,
      thirdPartyName: thirdParty,
      status: "posted",
      lines: {
        create: [
          {
            accountId: accounts.gastoId,
            accountCode: "519505",
            debitCents: 10_000,
            creditCents: 0,
          },
          {
            accountId: accounts.cajaId,
            accountCode: "110505",
            debitCents: 0,
            creditCents: 10_000,
          },
        ],
      },
    },
  });
}

test.describe("ordenar columnas contabilidad", () => {
  const token = randomUUID();
  const email = `contab-sort-${token}@example.test`;
  const password = `Sort-${token}`;
  let restaurantId = "";

  test.beforeAll(async () => {
    const restaurant = await db.restaurant.create({
      data: {
        name: "Contab sort QA",
        slug: `contab-sort-${token}`,
        country: "CO",
        enabledModules: ["accounting"],
        businessDayCutoffHour: 0,
      },
    });
    restaurantId = restaurant.id;
    const hash = await bcrypt.hash(password, 10);
    await db.user.create({
      data: { email, passwordHash: hash, role: "operator", restaurantId },
    });
    const sup = await db.supplier.create({ data: { restaurantId, name: "Proveedor QA" } });
    await db.expense.createMany({
      data: [
        {
          restaurantId,
          recurring: false,
          number: 2,
          date: new Date("2026-10-02"),
          category: "Beta",
          supplierId: sup.id,
          amountCents: 20_000,
          payableCents: 20_000,
          paidCents: 20_000,
        },
        {
          restaurantId,
          recurring: false,
          number: 1,
          date: new Date("2026-10-01"),
          category: "Alpha",
          supplierId: sup.id,
          amountCents: 10_000,
          payableCents: 10_000,
          paidCents: 10_000,
        },
      ],
    });
    await db.ledgerAccount.createMany({
      data: [
        {
          restaurantId,
          code: "110505",
          name: "Caja general",
          type: "activo",
          nature: "debito",
          level: 4,
          parentCode: "1105",
          postable: true,
          active: true,
        },
        {
          restaurantId,
          code: "513505",
          name: "Gasto QA",
          type: "gasto",
          nature: "debito",
          level: 4,
          parentCode: "5135",
          postable: true,
          active: true,
        },
        {
          restaurantId,
          code: "413505",
          name: "Ingresos ventas",
          type: "ingreso",
          nature: "credito",
          level: 4,
          parentCode: "4135",
          postable: true,
          active: true,
        },
      ],
    });
    await db.ledgerAccount.create({
      data: {
        restaurantId,
        code: "519505",
        name: "Gasto operativo",
        type: "gasto",
        nature: "debito",
        level: 4,
        parentCode: "5195",
        postable: true,
        active: true,
      },
    });
    const caja = await db.ledgerAccount.findFirstOrThrow({
      where: { restaurantId, code: "110505" },
      select: { id: true },
    });
    const gasto519 = await db.ledgerAccount.findFirstOrThrow({
      where: { restaurantId, code: "519505" },
      select: { id: true },
    });
    const accounts = { cajaId: caja.id, gastoId: gasto519.id };
    await seedJournalEntry(restaurantId, accounts, "2026-10-03", "Glosa Charlie", 3, "Zeta SA");
    await seedJournalEntry(restaurantId, accounts, "2026-10-01", "Glosa Alpha", 1, "Alfa SA");
    await seedJournalEntry(restaurantId, accounts, "2026-10-02", "Glosa Bravo", 2, "Beta SA");

    await db.budget.create({
      data: {
        restaurantId,
        year: 2026,
        month: 10,
        accountCode: "513505",
        monthlyCents: 100_000,
      },
    });
    await db.bankStatementLine.create({
      data: {
        restaurantId,
        date: new Date("2026-10-05"),
        description: "Transferencia QA",
        amountCents: -50_000,
        status: "pending",
        importBatch: "e2e",
      },
    });
    await db.fixedAsset.createMany({
      data: [
        {
          restaurantId,
          name: "Equipo B",
          code: "AF-002",
          purchaseDate: new Date("2025-01-01"),
          purchaseCents: 500_000,
          salvageCents: 0,
          usefulLifeMonths: 60,
          assetAccountCode: "152405",
          depreciationAccountCode: "159205",
          expenseAccountCode: "516005",
          active: true,
        },
        {
          restaurantId,
          name: "Equipo A",
          code: "AF-001",
          purchaseDate: new Date("2025-02-01"),
          purchaseCents: 300_000,
          salvageCents: 0,
          usefulLifeMonths: 48,
          assetAccountCode: "152405",
          depreciationAccountCode: "159205",
          expenseAccountCode: "516005",
          active: true,
        },
      ],
    });
    await db.deferredItem.create({
      data: {
        restaurantId,
        name: "Póliza anual",
        kind: "expense",
        totalCents: 1_200_000,
        startDate: new Date("2026-01-01"),
        months: 12,
        sourceAccountCode: "110505",
        deferralAccountCode: "170505",
        targetAccountCode: "519505",
      },
    });
    await db.deferredItem.create({
      data: {
        restaurantId,
        name: "Anticipo cliente",
        kind: "income",
        totalCents: 600_000,
        startDate: new Date("2026-02-01"),
        months: 6,
        sourceAccountCode: "110505",
        deferralAccountCode: "270505",
        targetAccountCode: "413505",
      },
    });

    const table = await db.table.create({
      data: { restaurantId, number: 7, qrToken: `contab-${token}` },
    });
    const bebidas = await db.category.create({
      data: { restaurantId, slug: "bebidas", label: "Bebidas", sortOrder: 1 },
    });
    const platos = await db.category.create({
      data: { restaurantId, slug: "platos", label: "Platos", sortOrder: 2 },
    });
    const itemCola = await db.menuItem.create({
      data: {
        restaurantId,
        categoryId: bebidas.id,
        name: "Cola",
        priceCents: 5_000,
        sortOrder: 1,
      },
    });
    const itemPasta = await db.menuItem.create({
      data: {
        restaurantId,
        categoryId: platos.id,
        name: "Pasta",
        priceCents: 8_000,
        sortOrder: 2,
      },
    });
    const order = await db.order.create({
      data: {
        restaurantId,
        tableId: table.id,
        shortCode: `PNL-${token}`,
        status: "paid",
        subtotalCents: 13_000,
        totalCents: 13_000,
        paidAt: new Date("2026-10-15T20:00:00.000Z"),
      },
    });
    await db.orderItem.createMany({
      data: [
        {
          orderId: order.id,
          menuItemId: itemCola.id,
          qty: 1,
          nameSnapshot: "Cola",
          priceCentsSnapshot: 5_000,
        },
        {
          orderId: order.id,
          menuItemId: itemPasta.id,
          qty: 1,
          nameSnapshot: "Pasta",
          priceCentsSnapshot: 8_000,
        },
      ],
    });
  });

  test.afterAll(async () => {
    if (restaurantId) {
      await db.journalEntry.deleteMany({ where: { restaurantId } });
      await db.restaurant.delete({ where: { id: restaurantId } });
    }
    await db.$disconnect();
  });

  test("gastos: tres estados en encabezado fecha", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name === "mobile", "Encabezados de gastos solo en escritorio ancho (@3xl)");
    await loginOperator(page, email, password);
    await page.goto("/operator/contabilidad?tab=expenses&fechas=todas");
    const dateHdr = page.getByRole("columnheader", { name: /Ordenar por Fecha/i });
    await expect(dateHdr).toBeVisible({ timeout: 60_000 });
    await dateHdr.getByRole("button").click();
    await expect(dateHdr).toHaveAttribute("aria-sort", "ascending");
    await expect(page.getByRole("button", { name: /Alpha/i }).first()).toBeVisible();
    await page.screenshot({ path: shot(testInfo, "gastos-sort-asc") });
    await dateHdr.getByRole("button").click();
    await expect(dateHdr).toHaveAttribute("aria-sort", "descending");
    await dateHdr.getByRole("button").click();
    await expect(dateHdr).toHaveAttribute("aria-sort", "none");
    await page.screenshot({ path: shot(testInfo, "gastos-sort-default") });
  });

  test("activos: flecha en nombre", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name === "mobile", "Tabla de activos oculta en móvil");
    await loginOperator(page, email, password);
    await page.goto("/operator/contabilidad?tab=activos");
    const nameHdr = page.getByRole("columnheader", { name: /Ordenar por.*Nombre/i });
    await expect(nameHdr).toBeVisible({ timeout: 60_000 });
    await nameHdr.getByRole("button").click();
    await expect(nameHdr).toHaveAttribute("aria-sort", "ascending");
    await expect(page.getByText("Equipo A").first()).toBeVisible();
    await page.screenshot({ path: shot(testInfo, "activos-sort-nombre") });
  });

  test("capturas de las demás tablas del alcance", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name === "mobile", "Capturas de tablas densas en escritorio");
    const month = "2026-10";
    await loginOperator(page, email, password);
    await page.goto(`/operator/contabilidad?tab=presupuesto&month=${month}`);
    const presHdr = page.getByRole("columnheader", { name: /Ordenar por Cuenta/i });
    await presHdr.waitFor({ timeout: 60_000 });
    await presHdr.getByRole("button").click();
    await expect(presHdr).toHaveAttribute("aria-sort", "ascending");
    await page.screenshot({ path: shot(testInfo, "presupuesto-tabla") });

    await page.goto(`/operator/contabilidad?tab=chart`);
    const codeHdr = page.getByRole("columnheader", { name: /Código/i }).first();
    await codeHdr.waitFor();
    await codeHdr.getByRole("button").click();
    await page.screenshot({ path: shot(testInfo, "plan-cuentas") });

    await page.goto(`/operator/contabilidad?tab=bancos`);
    const bankHdr = page.getByRole("columnheader", { name: /Fecha/i }).first();
    await bankHdr.waitFor();
    await bankHdr.getByRole("button").click();
    await page.screenshot({ path: shot(testInfo, "bancos-tabla") });

    await page.goto(`/operator/contabilidad?tab=pnl&month=${month}`);
    await page.getByRole("tab", { name: "PYG" }).click();
    const catHdr = page.getByRole("columnheader", { name: /Categoría/i }).first();
    await expect(catHdr).toBeVisible({ timeout: 60_000 });
    await catHdr.getByRole("button").click();
    await expect(page.getByText("Bebidas").first()).toBeVisible();
    await page.screenshot({ path: shot(testInfo, "pnl-pyg-categoria") });

    await page.goto("/operator/contabilidad/diferidos");
    const defHdr = page.getByRole("columnheader", { name: /Ordenar por.*Nombre/i });
    await defHdr.waitFor({ timeout: 60_000 });
    await defHdr.getByRole("button").click();
    await page.screenshot({ path: shot(testInfo, "diferidos-tabla") });

    await page.goto("/operator/contabilidad/comprobantes?desde=2026-10-01&hasta=2026-10-31");
    await page.waitForURL(/\/comprobantes/);
    const voucherHdr = page.getByRole("columnheader", { name: /Ordenar por/i }).first();
    await expect(voucherHdr).toBeVisible({ timeout: 60_000 });
    await voucherHdr.getByRole("button").click();
    await expect(voucherHdr).toHaveAttribute("aria-sort", "ascending");
    await expect(page.getByRole("table").getByText("Glosa Alpha")).toBeVisible();
    await page.screenshot({ path: shot(testInfo, "comprobantes-tabla") });
  });

  const dirBtn = (sortBar: Locator) => sortBar.getByRole("button", { name: /Cambiar dirección/i });

  test("móvil 390: gastos ordenar por fecha y primer ítem", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile", "Solo viewport 390");
    await loginOperator(page, email, password);
    await page.goto("/operator/contabilidad?tab=expenses&fechas=todas");
    const sortBar = page.getByRole("group", { name: "Ordenar por" });
    await expect(sortBar).toBeVisible({ timeout: 60_000 });
    await sortBar.getByLabel("Ordenar por").selectOption({ label: "Fecha" });
    await page.waitForURL(/sort=date.*dir=asc/, { timeout: 60_000 });
    const expenseRows = page.locator('li:has(button[aria-label*="Abrir el gasto"])');
    await expect(expenseRows.first()).toContainText("Alpha");
    await page.screenshot({ path: shot(testInfo, "gastos-movil-orden") });
    await dirBtn(sortBar).click();
    await page.waitForURL(/sort=date.*dir=desc/);
    await expect(expenseRows.first()).toContainText("Beta");
  });

  test("móvil 390: comprobantes ordenar por glosa", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile", "Solo viewport 390");
    await loginOperator(page, email, password);
    await page.goto("/operator/contabilidad/comprobantes?desde=2026-10-01&hasta=2026-10-31");
    const sortBar = page.getByRole("group", { name: "Ordenar por" });
    await expect(sortBar).toBeVisible({ timeout: 60_000 });
    await sortBar.getByLabel("Ordenar por").selectOption({ label: "Descripción" });
    await page.waitForURL(/sort=memo.*dir=asc/);
    const cards = page.locator(".report-cards");
    await expect(cards.getByText("Glosa Alpha")).toBeVisible();
    await page.screenshot({ path: shot(testInfo, "comprobantes-movil-orden") });
  });

  test("móvil 390: activos ordenar por nombre", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile", "Solo viewport 390");
    await loginOperator(page, email, password);
    await page.goto("/operator/contabilidad?tab=activos");
    const sortBar = page.getByRole("group", { name: "Ordenar por" });
    await expect(sortBar).toBeVisible({ timeout: 60_000 });
    await sortBar.getByLabel("Ordenar por").selectOption({ label: "Nombre" });
    const cards = page.locator(".report-cards");
    await expect(cards.getByText("Equipo A")).toBeVisible();
    await page.screenshot({ path: shot(testInfo, "activos-movil-orden") });
  });

  test("móvil 390: capturas con control Ordenar por en el resto del alcance", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile", "Solo viewport 390");
    const month = "2026-10";
    await loginOperator(page, email, password);
    for (const [pathSuffix, shotName] of [
      [`/operator/contabilidad?tab=presupuesto&month=${month}`, "presupuesto-movil-orden"],
      [`/operator/contabilidad?tab=bancos`, "bancos-movil-orden"],
      [`/operator/contabilidad?tab=pnl&month=${month}`, "pnl-movil-orden"],
      [`/operator/contabilidad?tab=chart`, "plan-cuentas-movil-orden"],
      [`/operator/contabilidad/diferidos`, "diferidos-movil-orden"],
    ] as const) {
      await page.goto(pathSuffix);
      if (pathSuffix.includes("pnl")) {
        await page.getByRole("tab", { name: "PYG" }).click();
        await page.getByText(/Ventas por categoría/i).scrollIntoViewIfNeeded();
      }
      await expect(page.getByRole("group", { name: "Ordenar por" })).toBeVisible({ timeout: 60_000 });
      await page.screenshot({ path: shot(testInfo, shotName) });
    }
  });
});