import { test, expect, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import path from "node:path";

const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
test.skip(
  !["127.0.0.1", "localhost"].includes(database.hostname) ||
    database.pathname !== "/mesapay_contab_validation" ||
    !/^http:\/\/localhost:/.test(process.env.PLAYWRIGHT_BASE_URL ?? ""),
  "Isolated local app and mesapay_contab_validation required",
);

const db = new PrismaClient();
const SHOT_DIR =
  "/private/tmp/claude-501/-Users-nicolas-Documents-APPS-MESAPAY/cfb00752-6d82-4c78-aa03-d048f1179049/scratchpad/contab-orden";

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
  return path.join(SHOT_DIR, `${name}-${vp}.png`);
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
    await db.ledgerAccount.create({
      data: {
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
    });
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
    await db.fixedAsset.create({
      data: {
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
    });
    await db.fixedAsset.create({
      data: {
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
    });
  });

  test.afterAll(async () => {
    if (restaurantId) await db.restaurant.delete({ where: { id: restaurantId } });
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
    await page.screenshot({ path: shot(testInfo, "activos-sort-nombre") });
  });

  test("capturas de las demás tablas del alcance", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name === "mobile", "Capturas de tablas densas en escritorio");
    const month = "2026-10";
    await loginOperator(page, email, password);
    await page.goto(`/operator/contabilidad?tab=presupuesto&month=${month}`);
    await page.getByRole("columnheader", { name: /Ordenar por Cuenta/i }).waitFor({ timeout: 60_000 });
    await page.screenshot({ path: shot(testInfo, "presupuesto-tabla") });

    await page.goto(`/operator/contabilidad?tab=chart`);
    await page.getByRole("columnheader", { name: /Código/i }).waitFor();
    await page.screenshot({ path: shot(testInfo, "plan-cuentas") });

    await page.goto(`/operator/contabilidad?tab=bancos`);
    await page.getByRole("columnheader", { name: /Fecha/i }).waitFor();
    await page.screenshot({ path: shot(testInfo, "bancos-tabla") });

    await page.goto(`/operator/contabilidad?tab=pnl&month=${month}`);
    await page.getByRole("tab", { name: "PYG" }).click();
    await page.screenshot({ path: shot(testInfo, "pnl-tab") });

    await page.goto("/operator/contabilidad/diferidos");
    await page.screenshot({ path: shot(testInfo, "diferidos-tabla") });

    await page.goto("/operator/contabilidad/comprobantes?sort=date&dir=asc");
    await page.waitForURL(/\/comprobantes/);
    const sortHdr = page.getByRole("columnheader", { name: /Ordenar por/i }).first();
    if (await sortHdr.isVisible().catch(() => false)) await sortHdr.getByRole("button").click();
    await page.screenshot({ path: shot(testInfo, "comprobantes-tabla") });
  });

  test("móvil 390: captura gastos con URL de orden", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile", "Solo viewport 390");
    await loginOperator(page, email, password);
    await page.goto("/operator/contabilidad?tab=expenses&fechas=todas&sort=date&dir=asc");
    await page.waitForURL(/sort=date/);
    await page.screenshot({ path: shot(testInfo, "gastos-lista-movil") });
  });
});