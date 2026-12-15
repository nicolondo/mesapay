import { test, expect, type Locator, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { mkdirSync } from "node:fs";

const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
test.skip(
  !["127.0.0.1", "localhost"].includes(database.hostname)
    || !/^\/mesapay_.*validation$/.test(database.pathname)
    || !/^http:\/\/localhost:/.test(process.env.PLAYWRIGHT_BASE_URL ?? ""),
  "Isolated local app and validation database required",
);
const db = new PrismaClient();
const SCRATCH = process.env.UI_E2E_SCRATCH
  ?? "/private/tmp/claude-501/-Users-nicolas-Documents-APPS-MESAPAY/cfb00752-6d82-4c78-aa03-d048f1179049/scratchpad/ui-totales-buscador";

/** Totales de la fila «Total»: ~13 dígitos en el importe formateado; filas con ~9. */
const HUGE_SALES = 999_999_999_999_900;
const HUGE_CMV = 99_999_999_999_900;
const MID_SALES = 123_456_789_00;
const MID_CMV = 12_345_678_00;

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

async function expectNumericCellsNoOverlap(row: Locator) {
  const cells = row.locator("td");
  const count = await cells.count();
  expect(count).toBeGreaterThan(1);
  const boxes = await Promise.all(Array.from({ length: count }, (_, i) => cells.nth(i).boundingBox()));
  for (const box of boxes) expect(box).not.toBeNull();
  for (let i = 0; i < count - 1; i++) {
    const left = boxes[i]!;
    const right = boxes[i + 1]!;
    expect(left.x + left.width).toBeLessThanOrEqual(right.x + 1);
  }
}

test.beforeAll(() => {
  mkdirSync(SCRATCH, { recursive: true });
});

test("fila Total del P&L por categoría no solapa cifras grandes", async ({ page }, testInfo) => {
  const token = randomUUID();
  const password = `Pnl-${token}`;
  const restaurant = await db.restaurant.create({
    data: { name: "P&L layout QA", slug: `pnl-layout-${token}`, enabledModules: ["accounting", "inventory"] },
  });
  const user = await db.user.create({
    data: {
      email: `pnl-layout-${token}@example.test`,
      passwordHash: await bcrypt.hash(password, 10),
      role: "operator",
      restaurantId: restaurant.id,
    },
  });
  const suffix = (testInfo.project.use.viewport?.width ?? 390) <= 400 ? "390" : "1280";
  const pnlPayload = {
    month: "2026-12",
    pnl: {
      salesCents: HUGE_SALES,
      salesDetail: null,
      tipsCents: 0,
      taxesCents: 0,
      consumptionCents: HUGE_CMV,
      wasteCents: 0,
      expensesByCategory: [],
      purchasesReceivedCents: 0,
      expensesCents: 0,
      grossProfitCents: HUGE_SALES - HUGE_CMV,
      grossMarginPct: 83,
      operatingProfitCents: HUGE_SALES - HUGE_CMV,
      operatingMarginPct: 83,
      labor: null,
      primeCostPct: null,
      categoryBreakdown: [
        { category: "Bebidas", salesCents: HUGE_SALES - MID_SALES, cmvCents: HUGE_CMV - MID_CMV },
        { category: "Platos", salesCents: MID_SALES, cmvCents: MID_CMV },
      ],
    },
    taxSummary: {
      sales: {
        kind: "none",
        pct: 0,
        grossCents: 0,
        taxCents: 0,
        baseCents: 0,
        byRate: [],
        creditNotes: { grossCents: 0, baseCents: 0, taxCents: 0, count: 0 },
        refunds: { grossCents: 0, baseCents: 0, taxCents: 0 },
        net: { baseCents: 0, taxCents: 0, byRate: [] },
      },
      purchases: { ivaCents: 0, incCents: 0, retefuenteCents: 0, reteIvaCents: 0, reteIcaCents: 0 },
    },
  };
  try {
    const body = JSON.stringify(pnlPayload);
    await loginOperator(page, user.email, password);
    await page.route((url) => url.href.includes("/api/operator/accounting/pnl"), (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body }),
    );
    await Promise.all([
      page.waitForResponse((response) => response.url().includes("/api/operator/accounting/pnl") && response.ok()),
      page.goto("/operator/contabilidad?tab=pnl&month=2026-12"),
    ]);
    await expect(page.getByText("Ventas por categoría", { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("columnheader", { name: "Margen", exact: true })).toBeVisible();
    const totalRow = page.locator("table tfoot tr").first();
    await expect(totalRow.getByRole("rowheader", { name: "Total", exact: true })).toBeVisible();
    await expectNumericCellsNoOverlap(totalRow);
    const categoryTable = page.locator("section").filter({ hasText: "Ventas por categoría" });
    const hScroll = categoryTable.locator(".overflow-x-auto");
    await totalRow.scrollIntoViewIfNeeded();
    await expect(totalRow).toBeInViewport();
    await page.screenshot({ path: `${SCRATCH}/pnl-totales-${suffix}.png`, fullPage: false });
    if (suffix === "390") {
      const wide = await hScroll.evaluate((el) => el.scrollWidth > el.clientWidth + 4);
      if (wide) {
        await hScroll.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
        await page.screenshot({ path: `${SCRATCH}/pnl-totales-390-scroll.png`, fullPage: false });
      }
    }
  } finally {
    await db.restaurant.delete({ where: { id: restaurant.id } });
    await db.user.deleteMany({ where: { id: user.id } });
  }
});

test.afterAll(async () => { await db.$disconnect(); });