import { test, expect } from "@playwright/test";

test.use({ actionTimeout: 15_000, navigationTimeout: 60_000 });

const email = process.env.E2E_OPERATOR_EMAIL;
const password = process.env.E2E_OPERATOR_PASSWORD;
const base = new URL(process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3300");
const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
const sales = "/operator/reports/ventas";

test("restores the time axis and categories but always opens on this month from the menu", async ({ page }, info) => {
  test.skip(
    !email ||
      !password ||
      !["localhost", "127.0.0.1"].includes(base.hostname) ||
      !["localhost", "127.0.0.1"].includes(database.hostname) ||
      !/^\/mesapay_.*validation$/.test(database.pathname),
    "Requires a local app, validation database and operator credentials",
  );
  test.setTimeout(180_000);
  await page.context().addCookies([{ name: "MESAPAY_LOCALE", value: "es", url: base.origin }]);
  const csrf = await (await page.request.get("/api/auth/csrf")).json();
  const response = await page.request.post("/api/auth/callback/credentials", {
    headers: { "X-Auth-Return-Redirect": "1" },
    form: { csrfToken: csrf.csrfToken, email: email!, password: password!, callbackUrl: base.origin + sales },
  });
  expect(response.ok()).toBe(true);
  const capture = async (name: string) => {
    await page.screenshot({ path: info.outputPath(name + ".png"), style: "nextjs-portal{display:none!important}" });
  };

  await page.goto(sales);
  const period = page.getByRole("combobox", { name: /^Período/ });
  const payment = page.getByRole("radio", { name: "Hora del pago" });
  await expect(period).toHaveValue("mes");
  await payment.click();
  await expect(payment).toBeChecked();
  await period.selectOption("ayer");
  await expect(page).toHaveURL(/periodo=ayer/);
  await capture("01-ayer");
  await page.goto("/operator");
  await expect(page).toHaveURL(/\/operator\/?$/);
  await capture("02-resumen");
  await page.goto(sales);
  await expect(period).toHaveValue("mes");
  await expect(payment).toBeChecked();
  await expect(page).toHaveURL(new RegExp(`${sales.replace("/", "\\/")}(\\?|$)`));
  await expect(page).not.toHaveURL(/periodo=/);
  await capture("03-mes-y-eje");
  const scratch = process.env.VENTAS_CAPTURE_DIR;
  if (scratch) {
    await page.screenshot({
      path: `${scratch}/es-1280-reentrada.png`,
      fullPage: true,
      style: "nextjs-portal{display:none!important}",
    });
  }

  await page.goto(sales + "?comparar=no");
  await expect(period).toHaveValue("mes");
  await expect(page.getByRole("radio", { name: "Hora del pedido" })).toBeChecked();
  await period.selectOption("semana");
  await expect(page).toHaveURL(/periodo=semana/);
  await page.goto(sales);
  await expect(period).toHaveValue("mes");
  await period.selectOption("30d");
  await expect(page).toHaveURL(/periodo=30d/);
  await page.goto(sales);
  await expect(period).toHaveValue("mes");
});