/**
 * La ✕ de los popups sigue a la vista y se puede pulsar después de desplazar
 * el contenido hasta el final (pedido del dueño: «la ✕ se pierde al hacer
 * scroll»). Cubre cuatro diálogos representativos del patrón de columna de
 * `scrollDialogStickyHeader.ts`: ficha de insumo, detalle de mesa, detalle de
 * orden de compra y parámetros de nómina. El guardarraíl estático
 * (`scrollDialogStickyHeader.guard.test.ts`) cubre el resto del código.
 *
 *   DATABASE_URL=…/mesapay_<algo>_validation PLAYWRIGHT_BASE_URL=http://localhost:<puerto> \
 *     npx playwright test e2e/dialog-close-reachable.spec.ts
 */
import { test, expect, type Locator, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";
import es from "../messages/es.json";

const databaseUrl = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
test.skip(!["localhost", "127.0.0.1"].includes(databaseUrl.hostname) || !/^\/mesapay_.*validation$/.test(databaseUrl.pathname) || !/^http:\/\/localhost:/.test(process.env.PLAYWRIGHT_BASE_URL ?? ""), "Isolated local app and validation database required");
const db = new PrismaClient();
test.afterAll(() => db.$disconnect());

async function setup(page: Page) {
  const token = randomUUID(), password = `Dialog-${token}`;
  const headers = { "x-real-ip": `127.5.${parseInt(token.slice(0, 2), 16)}.${parseInt(token.slice(2, 4), 16)}` };
  await page.setExtraHTTPHeaders(headers);
  await page.route(/^https?:\/\//, (route) => ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  const restaurant = await db.restaurant.create({ data: { name: "Popups de prueba", slug: `dialog-close-${token}`, enabledModules: ["inventory", "purchasing", "staff"] } });
  const user = await db.user.create({ data: { email: `dialog-close-${token}@example.test`, passwordHash: await bcrypt.hash(password, 4), role: "operator", restaurantId: restaurant.id } });
  const supplier = await db.supplier.create({ data: { restaurantId: restaurant.id, name: "Proveedor de prueba" } });
  const ingredients = await Promise.all(Array.from({ length: 8 }, (_, i) => db.ingredient.create({ data: {
    restaurantId: restaurant.id, name: `Insumo de prueba ${i + 1}`, measureKind: "mass", reorderPointBase: 1000, reorderQtyBase: 2000,
  } })));
  await db.supplierIngredient.create({ data: { supplierId: supplier.id, ingredientId: ingredients[0].id, presentationLabel: "Bulto", contentQty: 25000 } });
  const order = await db.purchaseOrder.create({ data: { restaurantId: restaurant.id, supplierId: supplier.id, number: 1, status: "sent", sentAt: new Date() } });
  for (const ingredient of ingredients) {
    await db.purchaseOrderItem.create({ data: { purchaseOrderId: order.id, ingredientId: ingredient.id, qtyOrderedBase: 25000, expectedCostCents: 5000000 } });
  }
  const table = await db.table.create({ data: { restaurantId: restaurant.id, number: 1, qrToken: token } });
  const category = await db.category.create({ data: { restaurantId: restaurant.id, slug: "carta", label: "Carta" } });
  const dish = await db.menuItem.create({ data: { restaurantId: restaurant.id, categoryId: category.id, name: "Plato", priceCents: 2000000 } });
  const tableOrder = await db.order.create({ data: { restaurantId: restaurant.id, tableId: table.id, status: "placed", shortCode: token, subtotalCents: 24000000, totalCents: 24000000 } });
  const round = await db.round.create({ data: { orderId: tableOrder.id, seq: 1, status: "placed" } });
  for (let i = 0; i < 12; i++) {
    await db.orderItem.create({ data: { orderId: tableOrder.id, roundId: round.id, menuItemId: dish.id, nameSnapshot: `Plato de prueba ${i + 1}`, priceCentsSnapshot: 2000000, qty: 1 } });
  }
  const csrf = await (await page.request.get("/api/auth/csrf")).json();
  await page.request.post("/api/auth/callback/credentials", {
    headers: { ...headers, "X-Auth-Return-Redirect": "1" },
    form: { csrfToken: csrf.csrfToken, email: user.email, password, callbackUrl: `${process.env.PLAYWRIGHT_BASE_URL}/operator` },
  });
  expect((await (await page.request.get("/api/auth/session")).json()).user.id).toBe(user.id);
  return {
    ingredientId: ingredients[0].id, orderId: order.id, tableId: table.id,
    cleanup: async () => {
      // Las líneas de OC restringen el borrado de insumos y proveedores.
      await db.purchaseOrder.deleteMany({ where: { restaurantId: restaurant.id } });
      await db.restaurant.delete({ where: { id: restaurant.id } });
      await db.user.deleteMany({ where: { id: user.id } });
    },
  };
}

/** Desplaza todo lo desplazable del diálogo hasta el final y comprueba la ✕. */
async function expectCloseReachableAfterScroll(dialog: Locator, close: Locator) {
  await expect(dialog).toBeVisible();
  await expect(close).toBeVisible();
  const scrolled = await dialog.evaluate((root) => {
    const areas = [root, ...root.querySelectorAll("*")].filter((el) => {
      const style = getComputedStyle(el);
      return /(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 2;
    });
    for (const el of areas) el.scrollTop = el.scrollHeight;
    return areas.reduce((max, el) => Math.max(max, el.scrollTop), 0);
  });
  // Sin desbordamiento la prueba no demostraría nada.
  expect(scrolled).toBeGreaterThan(40);
  await expect.poll(() => close.evaluate((button) => {
    const r = button.getBoundingClientRect();
    if (r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth) return "fuera del viewport";
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return hit && button.contains(hit) ? "ok" : `tapada por ${hit?.tagName ?? "nada"}`;
  })).toBe("ok");
}

test("la ✕ sigue visible y pulsable al desplazar el popup hasta el final", async ({ page }, info) => {
  test.setTimeout(120_000);
  await page.setViewportSize(info.project.name === "mobile" ? { width: 390, height: 600 } : { width: 1280, height: 640 });
  const f = await setup(page);
  try {
    await page.goto(`/operator/settings/insumos?editar=${f.ingredientId}`);
    let dialog = page.getByRole("dialog", { name: es.opErp.editIngredient, exact: true });
    let close = dialog.getByRole("button", { name: es.opErp.cancel, exact: true }).first();
    await expectCloseReachableAfterScroll(dialog, close);
    await close.click();
    await expect(dialog).toBeHidden();

    await page.goto(`/operator/tables?open=${f.tableId}`);
    dialog = page.getByRole("dialog").filter({ hasText: "Plato de prueba 12" });
    close = dialog.getByRole("button", { name: es.opTables.close, exact: true });
    await expectCloseReachableAfterScroll(dialog, close);
    await close.click();
    await expect(dialog).toBeHidden();

    await page.goto(`/operator/compras?oc=${f.orderId}`);
    // El detalle de OC no declara role="dialog": se localiza por su capa.
    dialog = page.locator("div.fixed.inset-0").filter({ hasText: "Insumo de prueba 8" }).last();
    close = dialog.getByRole("button", { name: es.opErp.closeSheet, exact: true }).first();
    await expectCloseReachableAfterScroll(dialog, close);
    await close.click();
    await expect(dialog).toBeHidden();

    await page.goto("/operator/nomina");
    await page.getByRole("button", { name: es.opErp.payrollParams, exact: true }).click();
    dialog = page.getByRole("dialog", { name: es.opErp.payrollParams, exact: true });
    close = dialog.getByRole("button", { name: es.opErp.payrollCancel, exact: true }).first();
    await expectCloseReachableAfterScroll(dialog, close);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  } finally {
    await f.cleanup();
  }
});
