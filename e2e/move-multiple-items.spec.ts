import { test, expect } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import es from "../messages/es.json";

const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
const app = new URL(process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3300");
test.skip(!["localhost", "127.0.0.1"].includes(database.hostname) ||
  !/^\/mesapay_.*(?:_test|validation)$/.test(database.pathname) ||
  !["localhost", "127.0.0.1"].includes(app.hostname), "Requires an isolated local database and server");
const db = new PrismaClient();
const t = es.opTables;

test("select whole dishes, handle Back and a stale selection, then move the remaining bill", async ({ page }, info) => {
  test.setTimeout(150_000);
  const mobile = info.project.name === "mobile";
  const width = mobile ? 390 : 1440, height = mobile ? 844 : 900;
  await page.setViewportSize({ width, height });
  await page.route(/^https?:\/\//, route => ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname)
    ? route.continue() : route.abort());
  const id = randomUUID(), password = "Local-"+id;
  const resto = await db.restaurant.create({ data: { name: "Comedor del Parque", slug: "multi-"+id, country: "BR", adminOnlyTableMove: false } });
  const email = id+"@example.test";
  try {
    await db.user.create({ data: { restaurantId: resto.id, email, passwordHash: await bcrypt.hash(password, 4), role: mobile ? "mesero" : "operator" } });
    const tables = await Promise.all([1, 2, 3].map(number => db.table.create({ data: { restaurantId: resto.id, number, qrToken: randomUUID() } })));
    const src = await db.order.create({ data: { restaurantId: resto.id, tableId: tables[0].id, status: "placed",
      shortCode: randomUUID(), discountPct: 10, subtotalCents: 12000000, totalCents: 10800000, discountCents: 1200000 } });
    const round = await db.round.create({ data: { orderId: src.id, seq: 1, status: "placed" } });
    const cat = await db.category.create({ data: { restaurantId: resto.id, label: "Carta", slug: "carta" } });
    const menu = await db.menuItem.create({ data: { restaurantId: resto.id, categoryId: cat.id, name: "Plato", priceCents: 2000000 } });
    const dishes = await Promise.all(["Arroz con coco", "Sopa de tomate", "Limonada", "Patacones", "Ensalada"].map((nameSnapshot, i) => db.orderItem.create({
      data: { orderId: src.id, roundId: round.id, menuItemId: menu.id, nameSnapshot, priceCentsSnapshot: 2000000, qty: i === 0 ? 2 : 1 },
    })));
    await page.goto("/signin");
    await page.getByLabel("Correo", { exact: true }).fill(email);
    await page.getByLabel("Contraseña", { exact: true }).fill(password);
    await page.locator('button[type="submit"]').click();
    await page.waitForURL(url => !url.pathname.startsWith("/signin"));
    const path = mobile ? "/mesero/mesas" : "/operator/tables";
    await page.goto(path+"?open="+tables[0].id);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const start = button(t.moveItemsStart), move = button(t.moveItemsMove);
    const dish = (name: string) => page.getByRole("checkbox", { name });
    await start.click();
    await expect(move).toBeDisabled();
    await expect(dish(dishes[0].nameSnapshot)).toHaveAccessibleName(/2× Arroz con coco/);
    await dish(dishes[0].nameSnapshot).check();
    await page.evaluate(() => history.back());
    await expect(start).toBeVisible();
    await start.click();
    await expect(move).toBeDisabled();
    await expect(button(t.moveItem)).toHaveCount(0);
    await button(t.moveItemsSelectAll).click();
    await expect(page.getByText("5 seleccionados", { exact: true })).toBeVisible();
    await button(t.moveItemsSelectNone).click();
    await expect(move).toBeDisabled();
    for (const item of dishes.slice(0, 2)) await dish(item.nameSnapshot).check();
    if (!mobile) {
      await page.setViewportSize({ width: 360, height: 800 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await expect(move).toBeInViewport();
      await page.setViewportSize({ width, height });
    }
    await page.screenshot({ path: info.outputPath("seleccion-"+width+".png"), scale: "css", animations: "disabled" });
    await move.click();
    const picker = page.getByRole("dialog", { name: t.moveItemsPickTitle, exact: true });
    await expect(picker.getByRole("heading", { name: "2 platos" })).toBeVisible();
    await expect(picker.getByText(/descuento de la mesa destino/)).toBeVisible();
    await page.screenshot({ path: info.outputPath("destino-"+width+".png"), scale: "css", animations: "disabled" });
    // Another terminal changes a selected line after the destination picker opens.
    await page.route("**/api/operator/order-items/move", async route => {
      await db.orderItem.update({ where: { id: dishes[1].id }, data: { cancelledAt: new Date(), cancellationKind: "cancel" } });
      await route.continue();
    }, { times: 1 });
    const target = picker.getByRole("button", { name: "2 "+t.moveItemTableFree, exact: true });
    await target.click();
    await expect(picker.getByRole("alert")).toContainText(dishes[1].nameSnapshot);
    expect(await db.order.count({ where: { tableId: tables[1].id } })).toBe(0);
    // The next live refresh prunes one of the two dishes while the same picker is open.
    await expect(page.getByText("1 seleccionado", { exact: true })).toBeVisible({ timeout: 25000 });
    const posts: string[] = [];
    page.on("request", request => {
      if (request.method() === "POST" && request.url().endsWith("/api/operator/order-items/move")) posts.push(request.url());
    });
    await target.click();
    await expect(picker).toHaveCount(0);
    await expect(page.getByRole("dialog").getByRole("alert")).toHaveText(t.moveItemsChanged);
    expect(posts).toEqual([]);
    await dish(dishes[0].nameSnapshot).uncheck();
    await dish(dishes[2].nameSnapshot).check();
    await db.orderItem.update({ where: { id: dishes[2].id }, data: { cancelledAt: new Date(), cancellationKind: "comp" } });
    await expect(move).toBeDisabled({ timeout: 25000 });
    // Two whole lines out of three: the first source bill remains open.
    for (const item of [dishes[0], dishes[3]]) await dish(item.nameSnapshot).check();
    await move.click();
    await target.click();
    await expect(picker).toHaveCount(0);
    const tile = (i: number, tag: string) =>
      page.locator(tag+'[data-table-id="'+tables[i].id+'"]').filter({ visible: true }).first();
    await expect(tile(1, "button")).toBeVisible();
    expect((await db.order.findUniqueOrThrow({ where: { id: src.id } })).status).toBe("placed");
    await tile(0, "button").click();
    await expect(page.getByRole("dialog").getByText(dishes[4].nameSnapshot, { exact: true })).toBeVisible();
    await expect(start).toHaveCount(0);
    await expect(button(t.moveItem)).toBeVisible();
    await page.getByRole("dialog").getByRole("button", { name: t.close, exact: true }).click();
    await tile(1, "button").click();
    await start.click();
    await button(t.moveItemsSelectAll).click();
    await move.click();
    await expect(picker.getByRole("heading", { name: "2 platos" })).toBeVisible();
    await expect(picker.getByText(/descuento de la mesa destino/)).toBeVisible(); // source table 1 still has its discount
    await picker.getByRole("button", { name: "3 "+t.moveItemTableFree, exact: true }).click();
    await expect(tile(1, "a")).toContainText(t.tileFree);
    await expect(page.getByText(t.tileStateEmpty, { exact: true })).toHaveCount(0);
    expect((await db.order.findFirstOrThrow({ where: { tableId: tables[1].id } })).status).toBe("cancelled");
    expect(await db.orderItem.count({ where: { order: { tableId: tables[2].id } } })).toBe(2);
    const audit = await db.auditEvent.findMany({ where: { restaurantId: resto.id, kind: "order_item.move" } });
    expect(audit).toHaveLength(2);
    expect(audit.map(entry => entry.summary)).toContain("Transferiu 2 pratos da mesa 1 para a mesa 2.");
  } finally {
    await db.restaurant.delete({ where: { id: resto.id } });
    await db.user.deleteMany({ where: { email } });
  }
});
