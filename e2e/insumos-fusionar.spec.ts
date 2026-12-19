import { test, expect, type Locator } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import es from "../messages/es.json";

const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
test.skip(!["127.0.0.1", "localhost"].includes(url.hostname)
  || !/^\/mesapay_.*(?:validation|test)$/.test(url.pathname)
  || !/^http:\/\/localhost:\d+$/.test(process.env.PLAYWRIGHT_BASE_URL ?? ""), "Isolated local app required");
const db = new PrismaClient();
test.afterAll(() => db.$disconnect());
const t = es.opIngredientMerge;
const source = "Syrope de vainilla 750 ml";
const target = "Sirope de vainilla";

for (const width of [1280, 820, 390]) {
  test(`fusionar y consultar el historial a ${width}px`, async ({ page, isMobile }, info) => {
    test.skip(isMobile !== (width === 390));
    test.setTimeout(120000);
    await page.setViewportSize({ width, height: isMobile ? 844 : 900 });
    await page.route(/^https?:\/\//, (route) => ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
    const press = async (action: Locator) => {
      if (isMobile) await action.tap();
      else if (width === 820) { await action.focus(); await page.keyboard.press("Enter"); }
      else await action.click();
    };
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const shot = async (stage: string) => {
      const name = `${stage}-${width}.png`;
      await page.screenshot({ path: process.env.FUSION_SHOTS ? `${process.env.FUSION_SHOTS}/${name}` : info.outputPath(name), animations: "disabled", scale: "css" });
    };
    const token = randomUUID();
    const location = await db.restaurant.create({ data: { name: "Café Laurel · Chapinero", slug: "laurel-" + token,
      country: "CO", enabledModules: ["inventory", "purchasing", "recipes"] } });
    const restaurantId = location.id;
    const password = "Merge-" + token;
    const user = await db.user.create({ data: { email: token + "@example.test", passwordHash: await bcrypt.hash(password, 4),
      role: "operator", restaurantId, name: "Lucía Ríos" } });
    try {
      const supplier = await db.supplier.create({ data: { restaurantId, name: "Sabores del Valle" } });
      const category = await db.category.create({ data: { restaurantId, label: "Café", slug: "cafe" } });
      const item = await db.menuItem.create({ data: { restaurantId, categoryId: category.id, name: "Latte de vainilla", priceCents: 1290000 } });
      const recipe = await db.recipe.create({ data: { restaurantId, menuItemId: item.id } });
      const a = await db.ingredient.create({ data: { restaurantId, name: source, category: "Repostería", measureKind: "volume", barcode: "7701234567890" } });
      const b = await db.ingredient.create({ data: { restaurantId, name: target, category: "Bebidas", measureKind: "volume", barcode: "7701234567891" } });
      await db.ingredient.create({ data: { restaurantId, name: "Azúcar morena", measureKind: "mass" } });
      const other = (name: string) => db.ingredient.create({ data: { restaurantId, name, measureKind: "volume" } });
      const pack = await other("Jarabe de vainilla");
      const tax = await other("Esencia de vainilla");
      const ledger = await other("Extracto de vainilla");
      await db.supplierIngredient.create({ data: { ingredientId: pack.id, supplierId: supplier.id,
        presentationLabel: "Botella", contentQty: 1000, lastPriceCents: 4400000 } });
      await db.purchaseOrder.create({ data: { restaurantId, supplierId: supplier.id, number: 126,
        createdAt: new Date("2026-11-12T16:00:00Z"), items: { create: [a, tax].map(({ id }) => ({
          ingredientId: id, qtyOrderedBase: 750, expectedCostCents: 3300000, taxPct: 19,
        })) } } });
      await db.stockLevel.create({ data: { restaurantId, ingredientId: ledger.id, qtyBase: 250, totalValueCents: 1100000 } });
      if (width === 1280) {
        await db.ingredient.createMany({ data: Array.from({ length: 713 }, (_, i) => ({
          restaurantId, name: "Té en hojas · referencia " + (i + 1), measureKind: "mass" as const,
        })) });
      }
      for (const [i, ing] of [a, b].entries()) {
        const ingredientId = ing.id;
        const qtyBase = i ? 1500 : 750;
        const valueCents = i ? 7200000 : 3300000;
        const po = await db.purchaseOrder.create({ data: { restaurantId, supplierId: supplier.id, number: 127 + i,
          supplierInvoiceNumber: "FV-" + (784 + i), status: "received", items: { create: { ingredientId, qtyOrderedBase: qtyBase,
            expectedCostCents: valueCents, receivedQtyBase: qtyBase, receivedCostCents: valueCents } } } });
        await db.stockMovement.create({ data: { restaurantId, ingredientId, kind: "purchase_in", qtyBase, valueCents, purchaseOrderId: po.id } });
        await db.stockLevel.create({ data: { restaurantId, ingredientId, qtyBase, totalValueCents: valueCents } });
      }
      await db.stockCount.create({ data: { restaurantId, status: "closed", closedAt: new Date(),
        items: { create: { ingredientId: a.id, expectedQty: 750, countedQty: 750 } } } });
      await db.recipeItem.create({ data: { recipeId: recipe.id, ingredientId: a.id, qtyBase: 20 } });
      await db.supplierIngredient.create({ data: { ingredientId: a.id, supplierId: supplier.id, presentationLabel: "Botella", contentQty: 750, lastPriceCents: 3300000 } });
      await db.supplierInvoiceAlias.create({ data: { ingredientId: a.id, supplierId: supplier.id, sourceDescription: "JARABE VAINILLA", normalizedDescription: "jarabe vainilla" } });
      await Promise.all([page.waitForResponse((r) => r.url().endsWith("/api/auth/session") && r.ok()), page.goto("/signin")]);
      await page.getByLabel("Correo", { exact: true }).fill(user.email);
      await page.getByLabel("Contraseña", { exact: true }).fill(password);
      await press(page.locator('button[type="submit"]'));
      await page.waitForURL((u) => u.pathname === "/operator");
      await page.goto("/operator/settings/insumos");
      const menu = button(`Acciones de ${source}`);
      await expect(menu).toBeVisible();
      await press(menu);
      await press(page.getByRole("menuitem", { name: es.opErp.mergeAction }));
      await expect(page.getByRole("dialog", { name: t.title })).toBeVisible();
      if (!isMobile) await page.keyboard.press("Escape");
      else await press(button(t.close));
      await press(button(`Ver los movimientos de ${source}`));
      await press(button(es.opErp.mergeAction));
      const dialog = page.getByRole("dialog", { name: t.title });
      await expect(dialog.getByRole("button").nth(1)).toContainText(target);
      await expect(dialog.getByRole("button", { name: /Azúcar/ })).toHaveCount(0);
      const search = dialog.getByRole("searchbox");
      await search.fill("azucar");
      const differentUnit = dialog.getByRole("button", { name: /Azúcar morena/ });
      await expect(differentUnit).toBeDisabled();
      await expect(differentUnit).toContainText(/otra unidad.*kg/i);
      await expect(dialog.getByRole("status")).not.toHaveText(t.empty);
      await shot("unidad");
      await search.clear();
      const checkLayout = async (modal: Locator) => {
        expect(await modal.evaluate((root) => {
          const r = root.getBoundingClientRect();
          return r.left >= 0 && r.right <= innerWidth + 1 && r.top >= 0 && r.bottom <= innerHeight + 1
            && [...root.querySelectorAll("div,span,button,dt,dd,p,a")].every((el) => el.scrollWidth <= el.clientWidth + 1 || !el.clientWidth)
            && [...root.querySelectorAll("button")].every((btn) => btn.scrollHeight <= btn.clientHeight + 1);
        })).toBe(true);
      };
      const alert = dialog.getByRole("alert");
      await press(dialog.getByRole("button", { name: /Jarabe de vainilla/ }));
      await expect(alert).toContainText(supplier.name);
      await expect(alert).toContainText("0.75 L");
      await expect(alert).toContainText("1 L");
      await expect(alert.getByRole("link")).toHaveAttribute("href", "/operator/settings/proveedores");
      await expect(alert).toContainText(t.errors_pack);
      await expect(alert).toContainText(/elimina.*historial de precios/i);
      await checkLayout(dialog);
      await shot("pack");
      await press(dialog.getByRole("button", { name: /Esencia de vainilla/ }));
      await expect(alert).toContainText(t.errors_tax);
      await expect(alert).toContainText("0126");
      await expect(alert).toContainText("2026");
      await press(dialog.getByRole("button", { name: /Extracto de vainilla/ }));
      await expect(alert).toContainText(t.errors_ledger);
      await expect(alert).toContainText(/soporte de MESAPAY/i);
      await expect(alert).toContainText(ledger.name);
      await expect(alert).toContainText("0.25 L");
      await expect(alert).toContainText("11,000");
      await shot("ledger");
      await search.fill("vainilla");
      await press(dialog.getByRole("button", { name: /Sirope de vainilla/ }));
      const review = page.getByRole("dialog", { name: t.review });
      await expect(review).toContainText("2.25 L");
      await expect(review).toContainText(/Repostería.*Bebidas.*totales/);
      await expect(review.getByText(t.resultLabel, { exact: true })).toHaveCount(1);
      await expect(review.getByText(t.counts_credits, { exact: true })).toHaveCount(0);
      const total = await review.getByText(t.value, { exact: true }).locator("..").locator("span").last().innerText();
      const avg = await review.getByText(t.average, { exact: true }).locator("..").locator("span").last().innerText();
      await expect(button(t.confirm)).toBeDisabled();
      await checkLayout(review);
      await shot("resumen");
      const check = review.getByRole("checkbox");
      if (isMobile) {
        await page.setViewportSize({ width, height: 480 });
        await checkLayout(review);
        const close = review.getByRole("button", { name: t.close, exact: true });
        const body = review.locator("header + div");
        const fixedControls = async () => {
          const controls = [close, button(t.back), button(t.confirm)];
          for (const control of controls) await expect(control).toBeInViewport({ ratio: 1 });
          return Promise.all(controls.map((control) => control.boundingBox()));
        };
        await expect(review).toHaveCSS("overflow-y", "hidden");
        const before = await fixedControls();
        await expect(check).not.toBeInViewport();
        await shot("resumen-inicio");
        await check.scrollIntoViewIfNeeded();
        expect(await body.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
        expect(await review.evaluate((el) => el.scrollTop)).toBe(0);
        expect(await fixedControls()).toEqual(before);
        await press(check);
        await expect(button(t.confirm)).toBeEnabled();
        await shot("resumen-desplazado");
        await press(close);
        await expect(review).toHaveCount(0);
        await press(button(es.opErp.mergeAction));
        await press(dialog.getByRole("button", { name: /Sirope de vainilla/ }));
        await expect(button(t.confirm)).toBeDisabled();
      }
      if (width === 820) { await check.focus(); await page.keyboard.press("Space"); }
      else await press(check);
      await press(button(t.back));
      await press(dialog.getByRole("button", { name: /Sirope de vainilla/ }));
      await expect(button(t.confirm)).toBeDisabled();
      if (width === 820) { await check.focus(); await page.keyboard.press("Space"); }
      else await press(check);
      await press(button(t.confirm));
      const result = page.getByRole("dialog", { name: t.done });
      await expect(result).toBeVisible();
      if (isMobile) await page.setViewportSize({ width, height: 844 });
      await expect(result.getByText(t.resultLabel, { exact: true })).toHaveCount(1);
      await expect(result.locator("dd").filter({ hasText: /^0$/ })).toHaveCount(0);
      await checkLayout(result);
      await shot("resultado");
      await press(button(t.finish));
      await expect(menu).toHaveCount(0);
      await press(button(`Ver los movimientos de ${target}`));
      await expect(page.getByText(/Lucía Ríos fusionó/)).toBeVisible();
      await expect(page.locator("[data-movement-row]")).toHaveCount(2);
      await expect(page.locator("[data-movement-row]").filter({ hasText: source })).toHaveCount(1);
      await expect(page.locator("[data-ledger-stock]")).toHaveText("2.25 L");
      const panel = page.locator("dl").filter({ has: page.locator("[data-ledger-stock]") });
      await expect(panel.getByText(avg, { exact: true })).toBeVisible();
      await expect(panel.getByText(total, { exact: true })).toBeVisible();
      await shot("historial");
      await page.goto(`/operator/settings/insumos?editar=${a.id}`);
      await expect(page.getByRole("dialog").locator("input").first()).toHaveValue(target);
    } finally {
      await db.recipe.deleteMany({ where: { restaurantId } });
      await db.purchaseOrder.deleteMany({ where: { restaurantId } });
      await db.auditEvent.deleteMany({ where: { restaurantId } });
      await db.restaurant.delete({ where: { id: restaurantId } });
      await db.user.deleteMany({ where: { id: user.id } });
    }
  });
}
