import { test, expect } from "@playwright/test";

test.use({ actionTimeout: 15_000, navigationTimeout: 60_000 });

const email = process.env.E2E_OPERATOR_EMAIL;
const password = process.env.E2E_OPERATOR_PASSWORD;
const base = new URL(process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3300");
const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
const sales = "/operator/reports/ventas";

test("productos y categorías aplicados quedan arriba en el desplegable", async ({ page }) => {
  test.skip(
    !email ||
      !password ||
      !["localhost", "127.0.0.1"].includes(base.hostname) ||
      !["localhost", "127.0.0.1"].includes(database.hostname) ||
      !/^\/mesapay_.*validation$/.test(database.pathname),
    "Requires local app, validation DB and credentials",
  );
  test.setTimeout(180_000);
  await page.context().addCookies([{ name: "MESAPAY_LOCALE", value: "es", url: base.origin }]);
  const csrf = await (await page.request.get("/api/auth/csrf")).json();
  const response = await page.request.post("/api/auth/callback/credentials", {
    headers: { "X-Auth-Return-Redirect": "1" },
    form: { csrfToken: csrf.csrfToken, email: email!, password: password!, callbackUrl: base.origin + sales },
  });
  expect(response.ok()).toBe(true);
  await page.goto(sales);

  const productField = page.locator(".mp-sales-field", { has: page.getByText("Producto", { exact: true }) });
  const productTrigger = productField.getByRole("button").first();
  await productTrigger.click();
  const productList = productField.locator("[role=listbox]");
  await productList.locator("[role=option]", { hasText: "Producto Zeta" }).click();
  await productList.locator("[role=option]", { hasText: "Producto Último" }).click();
  await productField.getByRole("button", { name: "Aplicar" }).click();
  await expect(page).toHaveURL(/producto=/);
  await expect(productTrigger).toContainText("2 productos");

  await productTrigger.click();
  const productRows = productList.locator("[role=option]");
  await expect(productRows.nth(1)).toContainText("Producto Último");
  await expect(productRows.nth(2)).toContainText("Producto Zeta");
  await productList.locator("[role=option]", { hasText: "Producto Alfa" }).click();
  await expect(productRows.nth(1)).toContainText("Producto Último");
  await expect(productRows.nth(2)).toContainText("Producto Zeta");
  await productField.getByRole("button", { name: "Aplicar" }).click();
  await expect(productTrigger).toContainText("3 productos");
  await productTrigger.click();
  await expect(productRows.nth(1)).toContainText("Producto Alfa");
  await expect(productRows.nth(2)).toContainText("Producto Último");
  await expect(productRows.nth(3)).toContainText("Producto Zeta");
  await productField.getByRole("button", { name: "Aplicar" }).click();

  await productTrigger.click();
  await page.keyboard.press("ArrowDown");
  await expect(productList.locator("[role=option][tabindex='0']")).toBeVisible();
  await page.keyboard.press("Escape");

  const categoryField = page.locator(".mp-sales-field", { has: page.getByText("Categoría", { exact: true }) });
  const categoryTrigger = categoryField.getByRole("button").first();
  await categoryTrigger.click();
  const categoryList = categoryField.locator("[role=listbox]");
  await categoryList.locator("[role=option]", { hasText: "Sub jugos" }).click();
  await categoryField.getByRole("button", { name: "Aplicar" }).click();
  await categoryTrigger.click();
  const catRows = categoryList.locator("[role=option]");
  await expect(catRows.nth(1)).toContainText("Bebidas");
  await expect(catRows.nth(2)).toContainText("Sub jugos");
  await page.keyboard.press("Escape");

  const scratch = process.env.VENTAS_CAPTURE_DIR;
  if (scratch) {
    const shot = async (name: string, width: number) => {
      await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
      await productTrigger.click();
      await productList.locator("[role=option]").first().waitFor();
      await page.screenshot({
        path: `${scratch}/${name}`,
        fullPage: false,
        style: "nextjs-portal{display:none!important}",
      });
      await page.keyboard.press("Escape");
    };
    await shot("producto-1280.png", 1280);
    await shot("producto-390.png", 390);
    await categoryTrigger.click();
    await categoryList.locator("[role=option]").first().waitFor();
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.screenshot({ path: `${scratch}/categoria-1280.png`, style: "nextjs-portal{display:none!important}" });
    await page.keyboard.press("Escape");
  }
});