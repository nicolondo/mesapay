// Gasto: proveedor escrito sin elegir (en rojo, guardar bloqueado con foco
// en el campo) y «Sugerir con IA» de la cuenta del gasto.
//
// La IA NUNCA es la real: este spec levanta un imitador local de
// POST /v1/messages en EXPENSE_AI_MOCK_PORT, y la app debe arrancar con
// ANTHROPIC_BASE_URL=http://127.0.0.1:<puerto> y una ANTHROPIC_API_KEY
// falsa. Sin EXPENSE_AI_MOCK_PORT, los casos de IA se saltan.
import { test, expect, type Locator, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import http from "node:http";
import { randomUUID } from "node:crypto";

const application = new URL(process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3300");
const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
test.skip(
  !["localhost", "127.0.0.1"].includes(application.hostname)
    || !["localhost", "127.0.0.1"].includes(database.hostname)
    || !/^\/mesapay_.*(?:test|validation)$/.test(database.pathname),
  "Requiere app y base locales aisladas",
);
test.setTimeout(120_000);
test.use({ actionTimeout: 15_000, navigationTimeout: 60_000 });
const SHOTS = process.env.GASTOS_SHOTS_DIR;
const MOCK_PORT = Number(process.env.EXPENSE_AI_MOCK_PORT ?? 0);
/** Respuesta lenta del imitador: menos que el tope del servidor (15 s). */
const SLOW_MS = 2_500;
const db = new PrismaClient();
const tenants: string[] = [];

/** Peticiones que recibió el imitador de Anthropic. */
const aiCalls: Array<{
  model: string; tools?: unknown; tool_choice?: unknown; max_tokens: number; prompt: string;
  output_config?: { format?: { type: string; schema: Record<string, unknown> } };
}> = [];
/** Lo que el registro debería resolver para el uso `chart` sin preferencia guardada. */
const CHART_MODEL = "claude-haiku-4-5";
let mock: http.Server | null = null;

test.beforeAll(async () => {
  if (!MOCK_PORT) return;
  mock = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      // Catálogo de modelos (Models API) que consulta el registro central.
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          data: [{ type: "model", id: CHART_MODEL, display_name: "Claude Haiku 4.5",
            created_at: "2025-10-01T00:00:00Z", max_tokens: 64000, capabilities: null }],
          has_more: false, first_id: CHART_MODEL, last_id: CHART_MODEL,
        }));
        return;
      }
      const j = JSON.parse(body || "{}");
      const prompt = JSON.stringify(j.messages ?? []);
      aiCalls.push({ model: j.model, tools: j.tools, tool_choice: j.tool_choice, output_config: j.output_config, max_tokens: j.max_tokens, prompt });
      if (prompt.includes("FALLA")) {
        // 400: el SDK no reintenta; la app lo trata como servicio caído.
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "simulado" } }));
        return;
      }
      const m = prompt.match(/(\d{6}) · Servicios públicos/);
      const code = /luz|energ/i.test(prompt) && m ? m[1] : "NINGUNA";
      // «LENTA»: contesta tarde, para las carreras con el formulario (I3).
      const delay = prompt.includes("LENTA") ? SLOW_MS : 0;
      setTimeout(() => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        // Salida estructurada: el JSON pedido como texto, con el turno terminado.
        id: "msg_local", type: "message", role: "assistant", model: j.model, stop_reason: "end_turn",
        stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
        content: [{ type: "text",
          text: JSON.stringify({ code, reason: "El recibo de energía es un servicio público del local." }) }],
      }));
      }, delay);
    });
  });
  await new Promise<void>((ok) => mock!.listen(MOCK_PORT, "127.0.0.1", ok));
});

async function fixture(page: Page, info: { project: { name: string } }, opts: { costCenter?: boolean } = {}) {
  if (info.project.name === "desktop") await page.setViewportSize({ width: 1280, height: 800 });
  const token = randomUUID();
  const password = `Expense-local-${token}`;
  const restaurant = await db.restaurant.create({ data: {
    name: "Gastos IA de prueba", slug: `expense-ai-${token}`, country: "CO",
    enabledModules: ["accounting"], kitchenPrintEnabled: false, barPrintEnabled: false, invoiceAutoPrint: false,
  } });
  tenants.push(restaurant.id);
  if (opts.costCenter) await db.costCenter.create({ data: { restaurantId: restaurant.id, name: "Cocina" } });
  const user = await db.user.create({ data: {
    restaurantId: restaurant.id, role: "operator", name: "Administrador de prueba",
    email: `expense-ai-${token}@example.test`, passwordHash: await bcrypt.hash(password, 4),
  } });
  const supplier = await db.supplier.create({ data: {
    restaurantId: restaurant.id, name: "Distribuidora Andina", taxId: "901944469-1", taxIdType: "NIT", personType: "juridica",
  } });
  await page.route(/^https?:\/\//, (route) =>
    ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname) ? route.fallback() : route.abort());
  await page.context().addCookies([{ name: "MESAPAY_LOCALE", value: "es", domain: application.hostname, path: "/" }]);
  const headers = { "x-real-ip": `127.13.${parseInt(token.slice(0, 2), 16)}.${parseInt(token.slice(2, 4), 16)}` };
  await page.setExtraHTTPHeaders(headers);
  const csrf = await (await page.request.get("/api/auth/csrf")).json();
  const login = await page.request.post("/api/auth/callback/credentials", {
    headers: { ...headers, "X-Auth-Return-Redirect": "1" },
    form: { csrfToken: csrf.csrfToken, email: user.email, password, callbackUrl: `${application.origin}/operator/contabilidad` },
  });
  expect(login.ok()).toBe(true);
  const suppliersLoaded = page.waitForResponse((r) => r.url().endsWith("/api/operator/suppliers") && r.request().method() === "GET");
  await page.goto("/operator/contabilidad?tab=expenses&month=2026-11");
  expect((await suppliersLoaded).ok()).toBe(true);
  await page.getByRole("button", { name: "Nuevo gasto", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Nuevo gasto", exact: true });
  await expect(dialog).toBeVisible();
  return { restaurant, supplier, dialog };
}

async function basicFields(dialog: Locator, description: string) {
  await dialog.getByRole("combobox", { name: /^Categoría/ }).fill("Servicios");
  await dialog.getByRole("textbox", { name: /^Monto/ }).fill("250000");
  await dialog.getByLabel(/^Fecha/).fill("2026-11-05");
  await dialog.getByRole("textbox", { name: "Descripción", exact: true }).fill(description);
}

async function shot(page: Page, info: { project: { name: string }; outputPath: (s: string) => string }, name: string) {
  const file = `${name}-${info.project.name === "desktop" ? "1280x800" : "390x844"}.png`;
  await page.screenshot({ path: SHOTS ? `${SHOTS}/${file}` : info.outputPath(file) });
}

test.afterEach(async () => {
  if (tenants.length) {
    await db.restaurant.deleteMany({ where: { id: { in: tenants } } });
    await db.platformEvent.deleteMany({ where: { restaurantId: { in: tenants } } });
  }
  tenants.splice(0);
});
test.afterAll(async () => {
  await db.$disconnect();
  await new Promise<void>((ok) => (mock ? mock.close(() => ok()) : ok()));
});

test("proveedor escrito sin elegir: rojo al salir, guardar bloqueado con foco, crear/borrar/elegir lo quitan", async ({ page }, info) => {
  const { supplier, dialog } = await fixture(page, info);
  await basicFields(dialog, "Tornillos y repuestos");
  const supplierField = dialog.getByRole("combobox", { name: /^Proveedor/ });
  await supplierField.fill("Ferretería La Nueva");
  // Mientras escribe no hay error.
  await expect(dialog.getByRole("alert").filter({ hasText: "No elegiste un proveedor" })).toHaveCount(0);
  await dialog.getByRole("textbox", { name: "Descripción", exact: true }).click();

  const error = dialog.locator("#expense-supplier-error");
  await expect(error).toHaveText(/No elegiste un proveedor de la lista\. Elige uno o crea «Ferretería La Nueva»/);
  await expect(supplierField).toHaveAttribute("aria-invalid", "true");
  await expect(supplierField).toHaveAttribute("aria-describedby", "expense-supplier-error");
  await expect(supplierField).toHaveValue("Ferretería La Nueva");
  const createBtn = dialog.getByRole("button", { name: "Crear proveedor «Ferretería La Nueva»", exact: true });
  await expect(createBtn).toBeVisible();
  await supplierField.scrollIntoViewIfNeeded();
  await shot(page, info, "1-proveedor-en-rojo");

  // Guardar NO guarda: el foco vuelve al campo.
  let posted = false;
  page.on("request", (r) => {
    if (r.url().endsWith("/api/operator/expenses") && r.method() === "POST") posted = true;
  });
  // Abajo del todo: el campo queda fuera de la vista antes de guardar.
  await dialog.getByRole("checkbox", { name: "Gasto recurrente (se repite cada mes)", exact: true }).scrollIntoViewIfNeeded();
  await expect(supplierField).not.toBeInViewport();
  await dialog.getByRole("button", { name: "Guardar", exact: true }).click();
  await expect(supplierField).toBeFocused();
  await expect(error).toBeVisible();
  await expect(supplierField).toBeInViewport();
  await page.waitForTimeout(600);
  expect(posted).toBe(false);
  await shot(page, info, "2-guardar-bloqueado-foco");

  // La acción abre el alta rápida con lo escrito; al cancelar, el aviso vuelve.
  await createBtn.click();
  const quick = page.getByRole("dialog", { name: "Nuevo proveedor", exact: true });
  await expect(quick).toBeVisible();
  await expect(quick.getByRole("textbox", { name: /^Nombre/ })).toHaveValue("Ferretería La Nueva");
  await expect(error).toHaveCount(0);
  await quick.getByRole("button", { name: "Cancelar" }).first().click();
  await expect(error).toBeVisible();

  // Borrar el texto quita el error.
  await dialog.getByRole("button", { name: "Quitar proveedor", exact: true }).click();
  await expect(error).toHaveCount(0);
  await expect(supplierField).not.toHaveAttribute("aria-invalid", "true");

  // Elegir de la lista también, y entonces sí guarda con ese proveedor.
  await supplierField.fill("Distri");
  await dialog.getByRole("textbox", { name: "Descripción", exact: true }).click();
  await expect(error).toBeVisible();
  await supplierField.click();
  await dialog.getByRole("option", { name: /^Distribuidora Andina/ }).click();
  await expect(error).toHaveCount(0);
  const saved = page.waitForResponse((r) => r.url().endsWith("/api/operator/expenses") && r.request().method() === "POST");
  await dialog.getByRole("button", { name: "Guardar", exact: true }).click();
  const res = await saved;
  expect(res.status()).toBe(201);
  const { expense } = await res.json();
  expect((await db.expense.findUniqueOrThrow({ where: { id: expense.id } })).supplierId).toBe(supplier.id);
});

test("«Sugerir con IA» elige una cuenta existente, dice por qué y maneja errores", async ({ page }, info) => {
  test.skip(!MOCK_PORT, "Necesita EXPENSE_AI_MOCK_PORT y la app apuntando al imitador");
  const { dialog } = await fixture(page, info);
  const account = dialog.getByRole("combobox", { name: "Cuenta del gasto", exact: true });
  const suggest = dialog.getByRole("button", { name: "Sugerir con IA", exact: true });
  const line = dialog.locator("#expense-account-ai");

  // Sin datos: pide la descripción y no llama al modelo.
  const before = aiCalls.length;
  await suggest.click();
  await expect(line).toHaveText(/Escribe una descripción del gasto/);
  expect(aiCalls.length).toBe(before);

  await basicFields(dialog, "Recibo de luz de noviembre");
  const answered = page.waitForResponse((r) => r.url().endsWith("/api/operator/expenses/account-suggest"));
  await suggest.click();
  expect((await answered).status()).toBe(200);
  await expect(account).toHaveValue(/Servicios públicos/);
  await expect(line).toHaveText("Sugerida por IA: El recibo de energía es un servicio público del local.");
  const call = aiCalls.at(-1)!;
  // Modelo resuelto por el registro (uso `chart`), con su catálogo en el imitador.
  expect(call.model).toBe(CHART_MODEL);
  expect(call.max_tokens).toBe(4096);
  // El catálogo salió del imitador (no hay otra base URL) y el registro eligió ese modelo
  // para `chart`. En caché tras la primera vez: el contador solo cuenta en este proceso.
  const catalog = await db.aiModelCatalog.findFirstOrThrow({ where: { checkedAt: { not: null } } });
  expect((catalog.models as Array<{ id: string }>).map((x) => x.id)).toEqual([CHART_MODEL]);
  expect((catalog.selections as Record<string, { effective: string }>).chart?.effective).toBe(CHART_MODEL);
  // JSON con esquema, sin tools ni tool_choice forzado.
  expect(call.tools).toBeUndefined();
  expect(call.tool_choice).toBeUndefined();
  expect(call.output_config?.format).toMatchObject({ type: "json_schema", schema: { required: ["code", "reason"] } });
  expect(call.prompt).toContain("Recibo de luz de noviembre");
  await account.scrollIntoViewIfNeeded();
  await shot(page, info, "3-cuenta-sugerida");

  // Servicio caído: error traducido; la cuenta ya elegida no se toca.
  await dialog.getByRole("textbox", { name: "Descripción", exact: true }).fill("FALLA del servicio");
  await suggest.click();
  await expect(line).toHaveText(/La IA no está disponible en este momento/);
  await expect(account).toHaveValue(/Servicios públicos/);
  await account.scrollIntoViewIfNeeded();
  await shot(page, info, "4-error-ia");

  // Sin cuenta adecuada.
  await dialog.getByRole("textbox", { name: "Descripción", exact: true }).fill("Algo sin cuenta clara");
  await suggest.click();
  await expect(line).toHaveText(/no encontró una cuenta de gasto adecuada/);

  // Guarda con la cuenta sugerida.
  const saved = page.waitForResponse((r) => r.url().endsWith("/api/operator/expenses") && r.request().method() === "POST");
  await dialog.getByRole("button", { name: "Guardar", exact: true }).click();
  const res = await saved;
  expect(res.status()).toBe(201);
  const { expense } = await res.json();
  const stored = await db.expense.findUniqueOrThrow({ where: { id: expense.id } });
  expect(stored.accountCode).toMatch(/^5135/);
});

test("M1 y M2: el NIT exacto se elige al salir; corregir lo escrito apaga el aviso hasta volver a salir", async ({ page }, info) => {
  const { supplier, dialog } = await fixture(page, info);
  await basicFields(dialog, "Pedido de bebidas");
  const supplierField = dialog.getByRole("combobox", { name: /^Proveedor/ });
  const error = dialog.locator("#expense-supplier-error");
  const description = dialog.getByRole("textbox", { name: "Descripción", exact: true });

  // M1: pegar el NIT con puntos y DV y salir → queda elegido, sin aviso.
  await supplierField.fill("901.944.469-1");
  await description.click();
  await expect(supplierField).toHaveValue(supplier.name);
  await expect(error).toHaveCount(0);

  // M2: con el aviso a la vista, seguir escribiendo lo apaga (no se
  // reanuncia en cada tecla) y vuelve al salir, con el texto nuevo.
  await dialog.getByRole("button", { name: "Quitar proveedor", exact: true }).click();
  await supplierField.fill("Ferre");
  await description.click();
  await expect(error).toContainText("«Ferre»");
  await supplierField.click();
  await supplierField.press("End");
  await supplierField.pressSequentially("tería");
  await expect(error).toHaveCount(0);
  await expect(supplierField).not.toHaveAttribute("aria-invalid", "true");
  await description.click();
  await expect(error).toContainText("«Ferretería»");
});

test("I3: una respuesta tardía no pisa la cuenta elegida a mano ni datos cambiados; Guardar la cancela", async ({ page }, info) => {
  test.skip(!MOCK_PORT, "Necesita EXPENSE_AI_MOCK_PORT y la app apuntando al imitador");
  const { dialog } = await fixture(page, info, { costCenter: true });
  const account = dialog.getByRole("combobox", { name: "Cuenta del gasto", exact: true });
  const suggest = dialog.getByRole("button", { name: "Sugerir con IA", exact: true });
  const busy = dialog.getByRole("button", { name: "Buscando cuenta…", exact: true });
  const line = dialog.locator("#expense-account-ai");
  const description = dialog.getByRole("textbox", { name: "Descripción", exact: true });

  // M4: con centros de costos, la cuenta y el centro van lado a lado y alineados.
  if (info.project.name === "desktop") {
    const a = await account.boundingBox();
    const c = await dialog.getByRole("combobox", { name: /^Centro de costos/ }).boundingBox();
    expect(Math.abs(a!.y - c!.y)).toBeLessThanOrEqual(1);
    await account.scrollIntoViewIfNeeded();
    await shot(page, info, "5-cuenta-y-centro-alineados");
  }

  // 1) Elige a mano mientras la IA busca: se cancela y su cuenta se queda.
  await basicFields(dialog, "Recibo de luz LENTA");
  await suggest.click();
  await expect(busy).toBeVisible();
  await account.click();
  await account.fill("513595");
  await dialog.getByRole("option", { name: /^513595/ }).click();
  await expect(dialog.getByRole("listbox", { name: "Cuentas" })).toBeHidden();
  await expect(suggest).toBeEnabled();
  await page.waitForTimeout(SLOW_MS + 1_000);
  await expect(account).toHaveValue(/^513595/);
  await expect(line).toHaveText("");

  // 2) Cambia la descripción mientras busca: no se aplica y lo dice.
  await dialog.getByRole("button", { name: "Volver a «Automática (por la categoría)»", exact: true }).click();
  await expect(account).toHaveValue(/^Automática/);
  // La ✕ deja la lista abierta en el flujo: se cierra antes de tocar el botón.
  await account.press("Escape");
  await expect(dialog.getByRole("listbox", { name: "Cuentas" })).toBeHidden();
  await suggest.click();
  await expect(busy).toBeVisible();
  await description.fill("Recibo de luz LENTA de diciembre");
  await expect(line).toHaveText(/Cambiaste los datos del gasto mientras la IA buscaba/, { timeout: SLOW_MS + 5_000 });
  await expect(account).toHaveValue(/^Automática/);
  await account.scrollIntoViewIfNeeded();
  await shot(page, info, "6-sugerencia-descartada");

  // 3) Guardar con la sugerencia en vuelo guarda lo que se ve («Automática»).
  await suggest.click();
  await expect(busy).toBeVisible();
  const saved = page.waitForResponse((r) => r.url().endsWith("/api/operator/expenses") && r.request().method() === "POST");
  await dialog.getByRole("button", { name: "Guardar", exact: true }).click();
  const res = await saved;
  expect(res.status()).toBe(201);
  const { expense } = await res.json();
  await page.waitForTimeout(SLOW_MS + 500);
  expect((await db.expense.findUniqueOrThrow({ where: { id: expense.id } })).accountCode).toBeNull();
});

test("M3: los avisos se leen en el tema oscuro", async ({ page }, info) => {
  test.skip(!MOCK_PORT, "Necesita EXPENSE_AI_MOCK_PORT y la app apuntando al imitador");
  const { dialog } = await fixture(page, info);
  await page.evaluate(() => document.documentElement.setAttribute("data-op-theme", "dark"));
  await basicFields(dialog, "FALLA del servicio");
  const supplierField = dialog.getByRole("combobox", { name: /^Proveedor/ });
  await supplierField.fill("Ferretería La Nueva");
  await dialog.getByRole("textbox", { name: "Descripción", exact: true }).click();
  await dialog.getByRole("button", { name: "Sugerir con IA", exact: true }).click();
  const line = dialog.locator("#expense-account-ai");
  await expect(line).toHaveText(/La IA no está disponible/);
  const colors = await page.evaluate(() => ({
    warn: getComputedStyle(document.getElementById("expense-account-ai")!).color,
    danger: getComputedStyle(document.getElementById("expense-supplier-error")!).color,
  }));
  // Tokens del tema oscuro (#D9A75A y #EE7B6B), no los del claro.
  expect(colors).toEqual({ warn: "rgb(217, 167, 90)", danger: "rgb(238, 123, 107)" });
  await shot(page, info, "7-oscuro-avisos");
});
