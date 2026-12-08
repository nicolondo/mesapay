import { test, expect, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import es from "../messages/es.json";

const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
const application = new URL(process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3300");
test.skip(
  !["localhost", "127.0.0.1"].includes(database.hostname) ||
  !/^\/mesapay_.*(?:test|validation)$/.test(database.pathname) ||
  !["localhost", "127.0.0.1"].includes(application.hostname),
  "Cancellation regression requires an isolated local database and app",
);
const db = new PrismaClient();

async function login(page: Page, email: string, password: string) {
  await page.route(/^https?:\/\//, (route) =>
    ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname)
      ? route.continue() : route.abort());
  await page.goto("/signin");
  await page.getByLabel("Correo", { exact: true }).fill(email);
  await page.getByLabel("Contraseña", { exact: true }).fill(password);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((url) => !url.pathname.startsWith("/signin"));
}

for (const width of [390, 1440]) {
  test(`a served dish removed from the bill leaves a releasable table at ${width}px`, async ({ browser }, testInfo) => {
    test.setTimeout(120_000);
    const token = randomUUID();
    const password = `Local-fixture-${token}`;
    const passwordHash = await bcrypt.hash(password, 10);
    const restaurant = await db.restaurant.create({ data: {
      slug: `cancellation-${token}`, name: "Cancelaciones de prueba",
      country: "CO", serviceMode: "table", enabledPaymentMethods: ["cash"],
      compEnabled: true, compAllowedRoles: ["operator", "mesero"],
      kitchenAutoFire: false, barAutoFire: false, kitchenPrintEnabled: false, barPrintEnabled: false,
    } });
    const table = await db.table.create({ data: { restaurantId: restaurant.id, number: 2, qrToken: randomUUID() } });
    const category = await db.category.create({ data: { restaurantId: restaurant.id, slug: "prueba", label: "Platos" } });
    const menu = await db.menuItem.create({ data: { restaurantId: restaurant.id, categoryId: category.id, name: "Plato de prueba", priceCents: 1_000_000 } });
    const admin = await db.user.create({ data: { restaurantId: restaurant.id, role: "operator", email: `admin-${token}@example.test`, passwordHash } });
    const order = await db.order.create({ data: { restaurantId: restaurant.id, tableId: table.id, shortCode: randomUUID(), status: "placed", subtotalCents: 5_490_000, totalCents: 5_490_000 } });
    const round = await db.round.create({ data: { orderId: order.id, seq: 1, status: "placed" } });

    await db.order.update({ where: { id: order.id }, data: { status: "served", servedAt: new Date() } });
    await db.orderItem.create({ data: { orderId: order.id, roundId: round.id, menuItemId: menu.id,
      nameSnapshot: "Sopa de arroz", qty: 1, priceCentsSnapshot: 5490000, kitchenStatus: "ready", servedAt: new Date() } });
    const context = await browser.newContext({ baseURL: application.origin, viewport: { width, height: 900 } });
    try {
      const page = await context.newPage();
      await login(page, admin.email, password);
      await page.goto(`/operator/tables?open=${table.id}`);
      await page.getByRole("button", {name: es.opTables.compItem, exact: true}).click();
      await page.getByPlaceholder(es.opTables.reasonPlaceholder).fill("Plato duplicado en otra mesa");
      await page.getByRole("button", {name: es.opTables.compCtaIdle, exact: true}).click();
      await expect.poll(async () => (await db.order.findUniqueOrThrow({where: {id: order.id}})).totalCents).toBe(0);
      await page.goto("/operator/tables");
      await page.getByRole("heading", {name: "Mesas", exact:true}).waitFor();
      await page.screenshot({path: testInfo.outputPath(`mesa-${width}.png`)});
      await expect(page.getByText(es.opTables.tileStateEmpty, {exact: true}).filter({visible: true}).first()).toBeVisible();
      await page.goto("/terminal");
      await expect(page.getByText(es.opTables.tileStateEmpty, { exact: true })).toBeVisible();
      await page.goto(`/operator/tables?open=${table.id}`);
      await page.getByRole("dialog").getByText(es.opTables.noActiveDishes, {exact:true}).waitFor();
      const release = page.getByRole("button", { name: es.opTables.releaseEmpty, exact: true });
      const addCharge = page.getByRole("button", { name: es.opTables.addFreeLine, exact: true });
      await release.scrollIntoViewIfNeeded();
      const geometry = (button: typeof release) => button.evaluate(el => {
        const bounds = el.getBoundingClientRect();
        return { x: bounds.x, width: bounds.width, height: bounds.height, radius: getComputedStyle(el).borderRadius };
      });
      expect(await geometry(release)).toEqual(await geometry(addCharge));
      await page.screenshot({path: testInfo.outputPath(`ficha-${width}.png`), scale: "css"});
      await release.click({timeout: 3000});
      await expect.poll(async () => (await db.order.findUniqueOrThrow({where:{id:order.id}})).status).toBe("cancelled");
      expect(await db.simpleInvoice.count({where:{orderId:order.id}})).toBe(0);
      if (width === 1440) {
        await db.shift.create({ data: { restaurantId: restaurant.id, openedById: admin.id, openingCashCents: 0 } });
        for (const number of [3, 4, 5]) {
          const extra = await db.table.create({ data: { restaurantId: restaurant.id, number, qrToken: randomUUID() } });
          await db.order.create({ data: { restaurantId: restaurant.id, tableId: extra.id, shortCode: randomUUID() } });
        }
        const close = () => page.request.post("/api/operator/shifts/close", { data: { declaredCashCents: 0 } });
        expect((await close()).status()).toBe(409);
        await page.goto("/operator/reports");
        const single = page.getByRole("button", {name: es.opTables.releaseEmpty, exact:true});
        await expect(page.getByText(es.opTables.releaseToCloseShift, { exact: true }).filter({ visible: true })).toBeVisible();
        await expect(single).toHaveCount(3);
        const all = page.getByRole("button", {name: es.opTables.releaseAllEmpty});
        const releaseAlert = page.getByRole("alert").filter({ hasText: /liberar/ });
        await page.route("**/api/operator/orders/*", route => route.abort(), { times: 3 });
        await all.click();
        await expect(releaseAlert).toHaveText("No se pudieron liberar 3 mesas.");
        await expect(all).toBeEnabled();
        await single.first().click();
        await expect(single).toHaveCount(2);
        await expect(releaseAlert).toHaveCount(0);
        // The first PATCH fails in transit. The second still releases its table.
        await page.route("**/api/operator/orders/*", route => route.abort(), { times: 1 });
        let resumeRefresh!: () => void;
        const gate = new Promise<void>(resolve => { resumeRefresh = resolve; });
        await page.route("**/api/operator/shifts/current", async route => {
          await gate;
          await route.continue();
        }, { times: 1 });
        try {
          await Promise.all([page.waitForRequest("**/api/operator/shifts/current"), all.click()]);
          await expect(all).toBeDisabled();
        } finally {
          resumeRefresh();
        }
        await expect(single).toHaveCount(1);
        await expect(releaseAlert).toHaveText("Se liberó 1 mesa. No se pudo liberar 1 mesa.");
        await single.click();
        await expect(single).toHaveCount(0);
        await expect(releaseAlert).toHaveCount(0);
        await expect(page.getByRole("button", { name: es.opReports.closeShift, exact: true })).toBeEnabled();
        const closed = await close();
        expect(closed.status()).toBe(200);
        expect((await closed.json()).breakdown.ordersClosed).toBe(0);
      }
    } finally {
      await context.close();
      await db.restaurant.delete({where:{id:restaurant.id}});
      await db.platformEvent.deleteMany({where:{restaurantId:restaurant.id}});
    }
  });
}
test.afterAll(() => db.$disconnect());
