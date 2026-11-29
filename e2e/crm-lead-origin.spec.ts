import { expect, test } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";

const app = new URL(process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost");
const database = new URL(process.env.DATABASE_URL ?? "postgres://localhost/invalid");
test.skip(![app, database].every(u => ["localhost", "127.0.0.1"].includes(u.hostname)) ||
  !/^\/mesapay_.*(?:test|validation)$/.test(database.pathname), "Requires isolated local services");
const db = new PrismaClient();
test.afterAll(() => db.$disconnect());

test("el listado muestra y combina el origen con la etapa, el buscador y la URL", async ({ page }, info) => {
  test.setTimeout(90_000);
  const password = randomUUID();
  const user = await db.user.create({ data: { role: "comercial", countryCode: "CO", name: "Comercial de prueba",
    email: password + "@example.invalid", passwordHash: await bcrypt.hash(password, 4) } });
  try {
    const cases = [
      ["Grupo Norte", "mcp", "apollo", "Apollo", "nuevo"],
      ["Grupo Sur", "manual", "apollo", "Apollo", "contactado"],
      ["Grupo Centro", "mcp", "directory", "IA · búsqueda en internet", "nuevo"],
      ["Grupo Este", "manual", "web_research", "Manual", "nuevo"],
      ["Grupo Oeste", "import", "other", "Importado", "nuevo"],
    ] as const;
    await db.crmLead.createMany({ data: cases.map(([name, createdVia, dataSource, , stage]) => ({
      name, createdVia, dataSource, stage, source: "Detalle de prueba", countryCode: "CO",
      createdByUserId: user.id, assignedToUserId: user.id,
    })) });
    await page.context().addCookies([{ name: "MESAPAY_LOCALE", value: "es", url: app.origin }]);
    const csrf = await (await page.request.get("/api/auth/csrf")).json();
    await page.request.post("/api/auth/callback/credentials", {
      headers: { "X-Auth-Return-Redirect": "1" }, form: {
        csrfToken: csrf.csrfToken, email: user.email, password, callbackUrl: app.origin + "/comercial/crm",
      },
    });
    await page.goto("/comercial/crm");
    for (const [name, , , label] of cases) {
      const card = page.getByTestId("crm-lead-card").filter({ has: page.getByRole("link", { name, exact: true }) });
      const badge = card.getByText(label, { exact: true });
      await expect(badge).toBeVisible();
      await expect(badge).toHaveAccessibleName(`Origen: ${label}`);
      await expect(badge).toHaveAttribute("title", `Origen: ${label}`);
    }
    await page.screenshot({ style: "nextjs-portal{display:none!important}", path: info.outputPath("origen-listado.png") });
    const filter = page.getByRole("combobox", { name: "Origen", exact: true });
    for (const [origin, name] of [["manual", "Grupo Este"], ["import", "Grupo Oeste"], ["ai_web", "Grupo Centro"]]) {
      await filter.selectOption(origin);
      await expect(page.getByRole("button", { name: /^Todos\s*1$/ })).toBeVisible();
      await expect(page.getByRole("link", { name, exact: true })).toBeVisible();
      await expect(page.getByTestId("crm-lead-card").filter({ visible: true })).toHaveCount(1);
    }
    await filter.selectOption("apollo");
    await expect(page).toHaveURL(/origin=apollo/);
    await expect(page.getByRole("button", { name: /^Todos\s*2$/ })).toBeVisible();
    await expect(page.getByRole("link", { name: "Grupo Centro" })).toHaveCount(0);
    await page.reload();
    await expect(filter).toHaveValue("apollo");
    await page.getByRole("button", { name: /^Nuevo\s*1$/ }).click();
    await expect(page.getByRole("link", { name: "Grupo Sur" })).toHaveCount(0);
    await page.getByRole("searchbox").fill("Grupo Norte");
    await expect(page.getByRole("button", { name: /^Todos\s*1$/ })).toBeVisible();
    const csv = await page.request.get("/api/crm/leads/export?origin=apollo");
    expect(csv.ok()).toBe(true);
    expect(await csv.text()).toContain("Apollo,mcp,apollo,Detalle de prueba,Comercial de prueba");
    await page.getByRole("link", { name: "Grupo Norte" }).click();
    await expect(page.getByRole("heading", { name: "Grupo Norte" })).toBeVisible();
    await expect(page.getByText("Detalle de prueba", { exact: true }).filter({ visible: true })).toBeVisible();
    await expect(page.getByText("Creado por", { exact: true }).filter({ visible: true })).toBeVisible();
    await page.getByRole("link", { name: "Volver al pipeline" }).click();
    await expect(filter).toHaveValue("apollo");
    await expect(page).toHaveURL(/origin=apollo/);
    await expect(page.getByRole("link", { name: "Grupo Norte" })).toBeVisible();
  } finally {
    await db.crmLead.deleteMany({ where: { createdByUserId: user.id } });
    await db.user.delete({ where: { id: user.id } });
  }
});
