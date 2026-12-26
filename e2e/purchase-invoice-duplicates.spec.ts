// Factura de compra leída con IA frente a insumos que ya existen con otro
// nombre (queja del dueño: «se están duplicando insumos»). Una línea parecida
// queda «por decidir»: se ven los candidatos, no se puede confirmar sin
// decidir, se elige uno (también uno archivado, restaurándolo) o se dice «Es un
// insumo nuevo» con nombre limpio. El caso normal no gana pasos.
//
// La lectura de la factura (OCR) se simula con una carga YA leída y guardada;
// el emparejamiento, el catálogo, la recomendación (sin IA real) y la
// confirmación usan la API y la base aislada de verdad.
import { test, expect, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import es from "../messages/es.json";
import type { PurchaseInvoiceExtraction } from "../src/lib/anthropic";
import type { InvoiceMatch } from "../src/lib/erp/invoiceMatch";

const application = new URL(process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3300");
const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
test.skip(
  !["localhost", "127.0.0.1"].includes(application.hostname)
    || !["localhost", "127.0.0.1"].includes(database.hostname)
    || !/^\/mesapay_.*(?:test|validation)$/.test(database.pathname),
  "Requiere app y base locales aisladas",
);
test.setTimeout(150_000);
test.use({ actionTimeout: 15_000, navigationTimeout: 60_000 });

const db = new PrismaClient();
const t = es.opErp;
const SHOTS = process.env.INVOICE_DUP_SHOTS_DIR;
const tenants: string[] = [];

test.afterAll(async () => {
  for (const restaurantId of tenants) {
    await db.stockMovement.deleteMany({ where: { restaurantId } });
    await db.purchaseOrder.deleteMany({ where: { restaurantId } });
    await db.user.deleteMany({ where: { restaurantId } });
    await db.restaurant.deleteMany({ where: { id: restaurantId } });
  }
  await db.$disconnect();
});

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const project = test.info().project.name;
  for (const theme of ["light", "dark"] as const) {
    // El panel del operador define el tema oscuro con data-op-theme.
    await page.evaluate((value) => {
      if (value === "dark") document.documentElement.setAttribute("data-op-theme", "dark");
      else document.documentElement.removeAttribute("data-op-theme");
    }, theme);
    await page.screenshot({ animations: "disabled", path: path.join(SHOTS, `${project}-${name}-${theme}.png`) });
  }
  await page.evaluate(() => document.documentElement.removeAttribute("data-op-theme"));
}

async function setup(page: Page) {
  page.setDefaultTimeout(15_000);
  const token = randomUUID();
  const password = `Dup-${token}`;
  const headers = { "x-real-ip": `127.2.${parseInt(token.slice(0, 2), 16)}.${parseInt(token.slice(2, 4), 16)}` };
  await page.setExtraHTTPHeaders(headers);
  const restaurant = await db.restaurant.create({ data: {
    name: "Insumos parecidos de prueba", slug: `insumos-dup-${token}`,
    enabledModules: ["inventory", "purchasing"], purchaseIvaDeductible: false,
  } });
  tenants.push(restaurant.id);
  const user = await db.user.create({ data: {
    email: `insumos-dup-${token}@example.test`, passwordHash: await bcrypt.hash(password, 4),
    role: "operator", restaurantId: restaurant.id,
  } });
  const supplier = await db.supplier.create({ data: { restaurantId: restaurant.id, name: "Licores del Valle", taxId: "900555111" } });
  const make = (name: string, measureKind: "mass" | "volume" | "count", active = true) =>
    db.ingredient.create({ data: { restaurantId: restaurant.id, name, measureKind, active } });
  const wine = await make("Vino Angelica Zapata Malbec", "count");
  const small = await make("Angelica Zapata Malbec 375 ml", "count");
  const blue = await make("Queso azul", "mass", false);
  const napkin = await make("Servilleta de mesa", "count");
  const lemon = await make("Limón tahití", "mass");

  let nextOcr: unknown = null;
  await page.route(/^https?:\/\//, (route) => (
    ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort()
  ));
  await page.route("**/dup-invoice.png", (route) => route.fulfill({
    contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200"><text x="10" y="40">FACTURA SINTETICA</text></svg>',
  }));
  await page.route("**/api/operator/purchase-invoices", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const response = nextOcr;
    nextOcr = null;
    await route.fulfill({ json: response });
  });
  const csrf = await (await page.request.get("/api/auth/csrf")).json();
  const login = await page.request.post("/api/auth/callback/credentials", {
    headers: { ...headers, "X-Auth-Return-Redirect": "1" },
    form: { csrfToken: csrf.csrfToken, email: user.email, password, callbackUrl: `${application.origin}/operator/compras` },
  });
  expect(login.ok()).toBe(true);

  async function openInvoice(descriptions: string[]) {
    const extraction: PurchaseInvoiceExtraction = {
      documentType: "factura", supplierNit: supplier.taxId, supplierName: supplier.name,
      supplierInvoiceNumber: `DUP-${randomUUID().slice(0, 8)}`, issueDate: "2026-12-10", currency: "COP",
      lines: descriptions.map((description) => ({
        description, quantity: 2, unit: / KG$/.test(description) ? "kg" : "un", unitPriceCents: 1_000_000, lineTotalCents: 2_000_000, taxPct: "0", confidence: 1,
        lineTotalTaxBasis: "net", unitPriceTaxBasis: "net", lineIncCents: 0,
      })),
      invoiceSubtotalCents: 2_000_000 * descriptions.length, invoiceTaxCents: 0,
      invoiceTotalCents: 2_000_000 * descriptions.length, invoiceIncCents: 0,
      retefuenteCents: 0, reteIvaCents: 0, reteIcaCents: 0, confidence: 1, notes: "",
    };
    const upload = await db.purchaseInvoiceUpload.create({ data: { restaurantId: restaurant.id, fileUrl: "/dup-invoice.png", extraction } });
    const read = await page.request.get(`/api/operator/purchase-invoices/${upload.id}`);
    expect(read.status()).toBe(200);
    const body = await read.json() as { upload: { fileUrl: string; extraction: PurchaseInvoiceExtraction }; match: InvoiceMatch };
    nextOcr = { uploadId: upload.id, fileUrl: body.upload.fileUrl, extraction: body.upload.extraction, match: body.match };
    await page.goto("/operator/compras");
    // Hidratado antes de soltar el archivo (WebKit muestra el input antes):
    // React ya enganchó sus manejadores al input.
    // Durante la navegación puede haber dos copias momentáneas: se espera una.
    await page.waitForFunction(() => {
      const inputs = document.querySelectorAll("#inv-upload-file");
      return inputs.length === 1 && Object.keys(inputs[0]).some((key) => key.startsWith("__react"));
    });
    await page.locator("#inv-upload-file").setInputFiles({ name: "factura.png", mimeType: "image/png", buffer: Buffer.from("ocr") });
    await expect(page.getByRole("heading", { name: t.invReviewTitle, exact: true })).toBeVisible();
    return { upload, match: body.match };
  }

  return { restaurant, supplier, wine, small, blue, napkin, lemon, openInvoice };
}

const dialog = (page: Page) => page.getByRole("dialog", { name: t.invReviewTitle, exact: true });
const panels = (page: Page) => dialog(page).getByTestId("invoice-line-decision");

async function confirm(page: Page, uploadId: string) {
  await dialog(page).getByRole("button", { name: t.invReviewModeDraft, exact: true }).click();
  const response = page.waitForResponse((r) => r.url().endsWith(`/purchase-invoices/${uploadId}/confirm`) && r.request().method() === "POST");
  await dialog(page).getByRole("button", { name: t.invReviewConfirm, exact: true }).click();
  const done = await response;
  expect(done.status(), await done.text()).toBe(201);
  await expect(dialog(page)).toHaveCount(0);
  const saved = await db.purchaseInvoiceUpload.findUniqueOrThrow({ where: { id: uploadId } });
  return db.purchaseOrder.findUniqueOrThrow({ where: { id: saved.purchaseOrderId! }, include: { items: true } });
}

test("una línea parecida queda por decidir: ver candidatos, bloqueo, elegir existente y archivado", async ({ page }) => {
  const f = await setup(page);
  // Recomendación simulada (nunca la IA real): confianza media, solo sugiere.
  await page.route("**/candidates-ai", (route) => route.fulfill({ json: { decisions: [
    { sourceLineIndex: 0, verdict: "same", ingredientId: f.wine.id, confidence: "medium", reason: "Mismo vino; la factura añade el tamaño." },
  ] } }));
  const { upload, match } = await f.openInvoice(["ANGELICA ZAPATA MALBEC 750 ML", "SERVILLETA DE MESA", "QUESO AZUL X KG"]);
  expect(match.lines.map((l) => (l as { decision?: string }).decision)).toEqual(["decide", "auto", "decide"]);

  await expect(panels(page)).toHaveCount(2);
  // El resumen de arriba no las cuenta como «se crearán».
  await expect(dialog(page).getByText("2 por decidir", { exact: true })).toBeVisible();
  await expect(dialog(page).getByText(/se crear/)).toHaveCount(0);
  const wine = panels(page).nth(0);
  await expect(wine.getByText(t.invDecideTitle)).toBeVisible();
  await expect(wine.getByTestId("invoice-candidate")).toHaveCount(2);
  await expect(wine.getByTestId("invoice-candidate").first()).toContainText(f.wine.name);
  await expect(wine.getByTestId("invoice-candidate").nth(1)).toContainText("375 ml");
  // La IA solo marca su sugerido dentro de la tarjeta, con el motivo; no elige.
  const suggested = wine.getByTestId("invoice-candidate").filter({ hasText: t.invDecideAiChip });
  await expect(suggested).toHaveCount(1);
  await expect(suggested).toContainText(f.wine.name);
  await expect(suggested).toContainText("Mismo vino; la factura añade el tamaño.");
  // La variante de otro tamaño dice en qué difiere.
  await expect(wine.getByTestId("invoice-candidate").filter({ hasText: "375 ml" })).toContainText(t.simPossibleVariant);
  await wine.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await shot(page, "01-por-decidir");

  // No se puede confirmar con líneas por decidir: mensaje y foco en la primera.
  await dialog(page).getByRole("button", { name: t.invReviewModeDraft, exact: true }).click();
  await dialog(page).getByRole("button", { name: t.invReviewConfirm, exact: true }).click();
  await expect(dialog(page).getByRole("alert").filter({ hasText: "Faltan decidir 2 líneas" })).toBeVisible();
  // El foco queda en la decisión pendiente, visible y no tapado por la cabecera fija de la tabla.
  await expect.poll(() => page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || !el.closest("[data-decision-key]")) return "sin foco en la decisión";
    const box = el.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + Math.min(12, box.width / 2), box.top + Math.min(8, box.height / 2));
    return hit && (hit === el || el.contains(hit)) ? "visible" : `tapado por ${hit?.tagName}`;
  }), { timeout: 5_000 }).toBe("visible");
  await expect.poll(() => wine.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  expect(await db.purchaseInvoiceUpload.findUniqueOrThrow({ where: { id: upload.id } })).toMatchObject({ status: "pending" });
  await shot(page, "02-bloqueo-al-confirmar");

  // «Es este»: el existente.
  await wine.getByTestId("invoice-candidate").filter({ hasText: f.wine.name }).click();
  await expect(panels(page)).toHaveCount(1);
  // El aviso cuenta en vivo lo que falta.
  await expect(dialog(page).getByRole("alert").filter({ hasText: "Falta decidir 1 línea" })).toBeVisible();

  // Candidato archivado: «Restaurar y usar».
  const blue = panels(page).first();
  await expect(blue.getByText(t.simArchived, { exact: true })).toBeVisible();
  await blue.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await shot(page, "03-candidato-archivado");
  page.once("dialog", (d) => void d.accept());
  await blue.getByTestId("invoice-candidate").click();
  await expect(panels(page)).toHaveCount(0);
  await expect(dialog(page).getByRole("alert").filter({ hasText: /decidir/ })).toHaveCount(0);

  const order = await confirm(page, upload.id);
  expect(order.items.map((i) => i.ingredientId).sort()).toEqual([f.wine.id, f.napkin.id, f.blue.id].sort());
  expect((await db.ingredient.findUniqueOrThrow({ where: { id: f.blue.id } })).active).toBe(true);
  expect(await db.ingredient.count({ where: { restaurantId: f.restaurant.id } })).toBe(5);
  const aliases = await db.supplierInvoiceAlias.findMany({ where: { supplierId: f.supplier.id }, orderBy: { sourceDescription: "asc" } });
  expect(aliases.map((a) => [a.sourceDescription, a.ingredientId])).toEqual([
    ["ANGELICA ZAPATA MALBEC 750 ML", f.wine.id], ["QUESO AZUL X KG", f.blue.id],
  ]);
});

test("«Es un insumo nuevo»: nombre limpio, aviso si se parece a otro, crea uno solo y lo recuerda", async ({ page }) => {
  const f = await setup(page);
  const { upload } = await f.openInvoice(["ANGELICA ZAPATA MALBEC RESERVA 750 ML"]);
  await expect(panels(page)).toHaveCount(1);
  await panels(page).getByTestId("invoice-decide-new").click();
  const name = panels(page).getByLabel(t.invDecideNewName, { exact: true });
  await expect(name).toHaveValue("Angelica Zapata Malbec Reserva 750 ml");
  // Un nombre que se parece a otro insumo vuelve a avisar.
  await name.fill("Servilletas de mesa");
  await expect(panels(page).getByText(t.invDecideNameWarning)).toBeVisible();
  await panels(page).evaluate((el) => el.scrollIntoView({ block: "center" }));
  await shot(page, "04-aviso-al-crear");
  await name.fill("Angelica Zapata Malbec Reserva 750 ml");
  await expect(panels(page).getByText(t.invDecideNameWarning)).toHaveCount(0);
  const order = await confirm(page, upload.id);
  const created = await db.ingredient.findFirstOrThrow({ where: { restaurantId: f.restaurant.id, name: "Angelica Zapata Malbec Reserva 750 ml" } });
  expect(order.items.map((i) => i.ingredientId)).toEqual([created.id]);
  expect(await db.ingredient.count({ where: { restaurantId: f.restaurant.id } })).toBe(6);
  expect((await db.supplierInvoiceAlias.findMany({ where: { supplierId: f.supplier.id } })).map((a) => a.ingredientId)).toEqual([created.id]);
  // La siguiente factura del mismo texto ya no duda.
  const next = await f.openInvoice(["ANGELICA ZAPATA MALBEC RESERVA 750 ML"]);
  expect((next.match.lines[0] as { decision?: string }).decision).toBe("auto");
  await expect(panels(page)).toHaveCount(0);
});

test("el caso normal (mismo nombre) no gana pasos; la IA, aunque esté segura, nunca elige sola", async ({ page }) => {
  const f = await setup(page);
  // El mismo nombre escrito igual (mayúsculas, tildes, «x KG» incluidos): se elige solo.
  const { upload } = await f.openInvoice(["SERVILLETA DE MESA", "LIMON TAHITI"]);
  await expect(dialog(page).getByTestId("invoice-review-line")).toHaveCount(2);
  await expect(panels(page)).toHaveCount(0);
  await shot(page, "05-caso-normal");
  const order = await confirm(page, upload.id);
  expect(order.items.map((i) => i.ingredientId).sort()).toEqual([f.napkin.id, f.lemon.id].sort());

  // Singular/plural: nunca solo; «parece el mismo» con el motivo a la vista.
  const plural = await f.openInvoice(["SERVILLETAS DE MESA"]);
  expect((plural.match.lines[0] as { decision?: string }).decision).toBe("decide");
  await expect(panels(page).getByTestId("invoice-candidate").first()).toContainText(t.simReasonPlural);
  await expect(panels(page).getByTestId("invoice-candidate").first()).toContainText(t.simLooksSame);
  await panels(page).evaluate((el) => el.scrollIntoView({ block: "center" }));
  await shot(page, "09-singular-plural");
  await panels(page).getByTestId("invoice-candidate").first().click();
  const pluralOrder = await confirm(page, plural.upload.id);
  expect(pluralOrder.items.map((i) => i.ingredientId)).toEqual([f.napkin.id]);

  await page.route("**/candidates-ai", (route) => route.fulfill({ json: { decisions: [
    { sourceLineIndex: 0, verdict: "same", ingredientId: f.wine.id, confidence: "high", reason: "Mismo vino." },
  ] } }));
  const second = await f.openInvoice(["ANGELICA ZAPATA MALBEC 750 ML"]);
  await expect(panels(page)).toHaveCount(1);
  const first = panels(page).getByTestId("invoice-candidate").first();
  await expect(first).toContainText(t.invDecideAiChip);
  await expect(first).toContainText(f.wine.name);
  await first.click();
  const saved = await confirm(page, second.upload.id);
  expect(saved.items.map((i) => i.ingredientId)).toEqual([f.wine.id]);
  // Lo eligió una persona: se recuerda para el proveedor.
  expect(await db.supplierInvoiceAlias.count({ where: { supplierId: f.supplier.id, ingredientId: f.wine.id } })).toBe(1);
});

test("el alta manual de un insumo avisa «ya existe uno parecido» y crea solo si se confirma", async ({ page }) => {
  const f = await setup(page);
  await page.goto("/operator/settings/insumos");
  await page.getByRole("button", { name: t.newIngredient, exact: true }).click();
  await page.getByPlaceholder(t.namePlaceholder, { exact: true }).fill("Servilletas de mesa");
  await page.getByRole("button", { name: t.save, exact: true }).click();
  const notice = page.getByTestId("similar-ingredients");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText(f.napkin.name);
  await expect(notice).toContainText(t.simLooksSame);
  expect(await db.ingredient.count({ where: { restaurantId: f.restaurant.id } })).toBe(5);
  await notice.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await shot(page, "06-alta-manual-parecido");
  await notice.getByRole("button", { name: t.simCreateAnyway, exact: true }).click();
  await expect(page.getByTestId("similar-ingredients")).toHaveCount(0);
  await expect.poll(() => db.ingredient.count({ where: { restaurantId: f.restaurant.id, name: "Servilletas de mesa" } })).toBe(1);
});

test("nada se crea en silencio: los insumos nuevos se confirman juntos en su bloque", async ({ page }) => {
  const f = await setup(page);
  const egg = await db.ingredient.create({ data: { restaurantId: f.restaurant.id, name: "Huevo Rojo", measureKind: "count" } });
  const { upload, match } = await f.openInvoice(["HUEVOS AA X 30", "BOLSA BASURA NEGRA 90X110", "TOALLA DE COCINA X 6"]);
  expect(match.lines.map((l) => (l as { decision?: string }).decision)).toEqual(["new", "new", "new"]);
  const block = dialog(page).getByTestId("new-ingredients-block");
  await expect(block).toBeVisible();
  await expect(block.getByRole("heading")).toHaveText("3 insumos nuevos por crear");
  await expect(block.getByTestId("new-ingredient-row")).toHaveCount(3);
  // «Mismo tipo de producto» a la vista antes de crear.
  await expect(block.getByTestId("new-ingredient-row").first()).toContainText(egg.name);
  await expect(panels(page)).toHaveCount(0);

  // No se guarda mientras haya insumos nuevos sin confirmar.
  await dialog(page).getByRole("button", { name: t.invReviewModeDraft, exact: true }).click();
  await dialog(page).getByRole("button", { name: t.invReviewConfirm, exact: true }).click();
  await expect(dialog(page).getByRole("alert").filter({ hasText: "Confirma los 3 insumos nuevos" })).toBeVisible();
  expect((await db.purchaseInvoiceUpload.findUniqueOrThrow({ where: { id: upload.id } })).status).toBe("pending");
  await block.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await shot(page, "07-bloque-nuevos");

  // Corrige un nombre y crea los tres con un solo botón.
  await block.getByTestId("new-ingredient-row").nth(2).getByLabel(t.invDecideNewName, { exact: true }).fill("Toalla de cocina");
  await block.getByTestId("new-ingredients-create").click();
  await expect(dialog(page).getByTestId("new-ingredients-block")).toHaveCount(0);
  await expect(dialog(page).getByRole("alert").filter({ hasText: /insumos? nuevos?/ })).toHaveCount(0);

  const order = await confirm(page, upload.id);
  const created = await db.ingredient.findMany({ where: { restaurantId: f.restaurant.id, id: { in: order.items.map((i) => i.ingredientId) } }, orderBy: { name: "asc" } });
  // Nombre limpio: mayúscula inicial en palabras largas, siglas cortas como venían.
  expect(created.map((i) => i.name)).toEqual(["Bolsa Basura Negra 90X110", "Huevos AA", "Toalla de cocina"]);
  // La decisión queda recordada: la próxima factura del proveedor las empareja solas.
  expect(await db.supplierInvoiceAlias.count({ where: { supplierId: f.supplier.id } })).toBe(3);
});

test("dos líneas nuevas que parecen el mismo insumo: el bloque pregunta «uno solo o dos» antes de crear", async ({ page }) => {
  const f = await setup(page);
  const { upload } = await f.openInvoice(["PIMIENTA GUAYABITA", "PIMIENTA GUAYAVITA", "SAL MARINA"]);
  const block = dialog(page).getByTestId("new-ingredients-block");
  const pair = block.getByTestId("new-ingredients-pair");
  await expect(pair).toHaveCount(1);
  await expect(pair).toContainText(t.invNewPairTitle);
  await expect(pair).toContainText("«Pimienta Guayabita»");
  await expect(pair).toContainText("«Pimienta Guayavita»");
  // Las dos filas en duda no salen con el botón: solo la sal.
  await expect(block.getByTestId("new-ingredients-create")).toHaveText("Crear este insumo");
  await pair.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await shot(page, "08-dos-lineas-iguales");

  await pair.getByRole("button", { name: t.invNewPairOne, exact: true }).click();
  await expect(block.getByTestId("new-ingredients-pair")).toHaveCount(0);
  // Tres líneas, «uno solo» en la pimienta: se crean dos insumos, y así se dice.
  await expect(block.getByTestId("new-ingredients-create")).toHaveText("Crear estos 2 insumos");
  await block.getByTestId("new-ingredients-create").click();
  const order = await confirm(page, upload.id);
  const ids = [...new Set(order.items.map((i) => i.ingredientId))];
  const created = await db.ingredient.findMany({ where: { id: { in: ids } }, orderBy: { name: "asc" } });
  // Tres líneas, dos insumos: la pimienta una sola vez.
  expect(order.items).toHaveLength(3);
  expect(created.map((i) => i.name)).toEqual(["Pimienta Guayabita", "Sal Marina"]);
});
