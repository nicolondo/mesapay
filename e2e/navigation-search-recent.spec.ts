import { test, expect, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { mkdirSync } from "node:fs";
import { navigationSearchRecentStorageKey } from "../src/lib/navigationSearchRecent";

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

test.beforeAll(() => {
  mkdirSync(SCRATCH, { recursive: true });
});

test("buscador: foco redondeado y grupo de recientes", async ({ page }, testInfo) => {
  const token = randomUUID();
  const password = `Nav-${token}`;
  const restaurant = await db.restaurant.create({
    data: { name: "Nav search QA", slug: `nav-search-${token}`, enabledModules: ["orders", "inventory", "accounting"] },
  });
  const user = await db.user.create({
    data: {
      email: `nav-search-${token}@example.test`,
      passwordHash: await bcrypt.hash(password, 10),
      role: "operator",
      restaurantId: restaurant.id,
    },
  });
  const scope = `${restaurant.id}:${user.id}`;
  const storageKey = navigationSearchRecentStorageKey(scope);
  const suffix = (testInfo.project.use.viewport?.width ?? 390) <= 400 ? "390" : "1280";
  try {
    await loginOperator(page, user.email, password);
    await page.goto("/operator/orders");
    await page.evaluate(
      ({ key, hrefs }) => localStorage.setItem(key, JSON.stringify(hrefs)),
      { key: storageKey, hrefs: ["/operator/inventario?tab=conteos", "/operator/contabilidad?tab=pnl"] },
    );
    await page.getByRole("button", { name: "Ir a una sección", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Ir a una sección", exact: true });
    await expect(dialog).toBeVisible();
    const searchWrap = dialog.locator(".mp-command-search");
    const searchInput = dialog.getByLabel("Ir a una sección", { exact: true });
    await searchInput.focus();
    await expect(searchWrap).toBeVisible();
    const wrapBox = await searchWrap.boundingBox();
    expect(wrapBox).not.toBeNull();
    await page.screenshot({ path: `${SCRATCH}/buscador-foco-${suffix}.png`, fullPage: false });
    const recentGroup = dialog.getByRole("group", { name: "Abiertos recientemente" });
    const allGroup = dialog.getByRole("group", { name: "Todas las secciones" });
    await expect(recentGroup.getByRole("link", { name: /Conteos/ })).toBeVisible();
    await expect(recentGroup.getByRole("link", { name: /PYG/ })).toBeVisible();
    await expect(allGroup.getByRole("link", { name: /^Resumen/ })).toBeVisible();
    await expect(recentGroup.getByRole("link", { name: /Resumen/ })).toHaveCount(0);
    await page.screenshot({ path: `${SCRATCH}/buscador-recientes-${suffix}.png`, fullPage: false });
  } finally {
    await db.restaurant.delete({ where: { id: restaurant.id } });
    await db.user.deleteMany({ where: { id: user.id } });
  }
});

test.afterAll(async () => { await db.$disconnect(); });