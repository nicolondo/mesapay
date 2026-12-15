/**
 * Capturas de evidencia: cabecera / ✕ visible con el diálogo desplazado.
 * Solo corre contra DB local `mesapay_dialogos_validation`.
 */
import { test, expect, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import es from "../messages/es.json";

const db = new PrismaClient();
const tErp = es.opErp;

const SCRATCH_DIALOGOS =
  "/private/tmp/claude-501/-Users-nicolas-Documents-APPS-MESAPAY/cfb00752-6d82-4c78-aa03-d048f1179049/scratchpad/dialogos";
const SCRATCH_COMPRAS =
  "/private/tmp/claude-501/-Users-nicolas-Documents-APPS-MESAPAY/cfb00752-6d82-4c78-aa03-d048f1179049/scratchpad/compras-pdf";

const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
const application = new URL(process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3300");

test.skip(
  !["localhost", "127.0.0.1"].includes(database.hostname) ||
    database.pathname !== "/mesapay_dialogos_validation" ||
    !["localhost", "127.0.0.1"].includes(application.hostname),
  "Requiere DATABASE_URL …/mesapay_dialogos_validation y app local",
);

const EMAIL = "mesero@casateresita.co";
const PASSWORD = "mesapay123";
const ADMIN_EMAIL = "admin@mesapay.co";

let samplePdfPath = "";
let ingredientId = "";

test.beforeAll(async () => {
  mkdirSync(SCRATCH_DIALOGOS, { recursive: true });
  mkdirSync(SCRATCH_COMPRAS, { recursive: true });

  const restaurant = await db.restaurant.findFirst({ where: { slug: "casa-teresita" } });
  if (!restaurant) throw new Error("Seed restaurant casa-teresita missing");
  await db.restaurant.update({
    where: { id: restaurant.id },
    data: {
      enabledModules: [
        "inventory",
        "purchasing",
        "accounting",
        "recipes",
        "staff",
        "crm",
      ],
    },
  });
  const existing = await db.ingredient.findFirst({
    where: { restaurantId: restaurant.id, name: "Insumo captura diálogo" },
  });
  const ing =
    existing ??
    (await db.ingredient.create({
      data: {
        restaurantId: restaurant.id,
        name: "Insumo captura diálogo",
        measureKind: "mass",
        trackInventory: true,
        active: true,
      },
    }));
  ingredientId = ing.id;
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= 3; i++) {
    const page = doc.addPage([595, 842]);
    page.drawText(`Factura de prueba — página ${i} / 3`, {
      x: 48,
      y: 780,
      size: 18,
      font,
      color: rgb(0.1, 0.1, 0.1),
    });
    page.drawText(
      "Líneas de relleno para forzar scroll en el visor de revisión de compras.",
      { x: 48, y: 740, size: 12, font },
    );
  }
  samplePdfPath = join(SCRATCH_COMPRAS, "factura-prueba-3pag.pdf");
  writeFileSync(samplePdfPath, await doc.save());
});

async function login(page: Page, email: string, callbackPath: string) {
  const csrf = await (await page.request.get("/api/auth/csrf")).json();
  const login = await page.request.post("/api/auth/callback/credentials", {
    headers: { "X-Auth-Return-Redirect": "1" },
    form: {
      csrfToken: csrf.csrfToken,
      email,
      password: PASSWORD,
      callbackUrl: `${application.origin}${callbackPath}`,
    },
  });
  expect(login.ok()).toBe(true);
}

async function snapScrolledDialog(
  page: Page,
  fileBase: string,
  viewport: { width: number; height: number },
  scrollY = 420,
  root?: ReturnType<Page["locator"]>,
) {
  const dialog = root ?? page.locator('[role="dialog"]').last();
  await expect(dialog).toBeVisible({ timeout: 30_000 });
  await dialog.evaluate((el, y) => {
    const scrollable =
      el.scrollHeight > el.clientHeight
        ? el
        : (el.querySelector(".overflow-y-auto, [class*=\"overflow-y-auto\"]") as HTMLElement | null);
    (scrollable ?? el).scrollTop = y;
  }, scrollY);
  await page.waitForTimeout(200);
  const suffix = `${viewport.width}x${viewport.height}`;
  await page.screenshot({
    path: join(SCRATCH_DIALOGOS, `${fileBase}-${suffix}-scrolled.png`),
    fullPage: false,
  });
}

for (const viewport of [
  { width: 390, height: 844, tag: "mobile" },
  { width: 1280, height: 800, tag: "desktop" },
] as const) {
  test.describe(`${viewport.tag} ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    test("insumo editar, gasto, OC, inventario, compras PDF, menú, admin, mesero", async ({
      browser,
    }) => {
      test.setTimeout(300_000);
      const ctx = await browser.newContext({ baseURL: application.origin });
      const page = await ctx.newPage();

      const step = async (label: string, fn: () => Promise<void>) => {
        try {
          await fn();
        } catch (err) {
          console.warn(`[dialogos-evidence] ${label}:`, err);
        }
      };

      await login(page, EMAIL, `/operator/settings/insumos?editar=${ingredientId}`);

      // Editar insumo (URL profunda + ficha abierta)
      await page.goto(`/operator/settings/insumos?editar=${ingredientId}`);
      await expect(page.getByRole("dialog", { name: tErp.editIngredient })).toBeVisible({
        timeout: 30_000,
      });
      await snapScrolledDialog(page, "insumo-editar", viewport);

      // Gasto
      await page.keyboard.press("Escape");
      await page.goto("/operator/contabilidad?tab=expenses");
      await page.getByRole("button", { name: tErp.newExpense, exact: true }).click({
        timeout: 30_000,
      });
      await snapScrolledDialog(page, "gasto-hoja", viewport);
      await page.keyboard.press("Escape");

      // Orden de compra nueva
      await page.goto("/operator/compras");
      await page
        .locator("#operator-content")
        .getByRole("button", { name: tErp.newOrder, exact: true })
        .click({ timeout: 30_000 });
      await expect(page.locator(".mp-fullscreen").last()).toBeVisible({ timeout: 15_000 });
      await snapScrolledDialog(page, "oc-nueva", viewport, 480, page.locator(".mp-fullscreen").last());
      await page.keyboard.press("Escape");

      await step("inventario-conteo", async () => {
        await page.goto("/operator/inventario");
        const countBtn = page.getByRole("button", { name: /conteo|Conteo|Iniciar/i }).first();
        if (await countBtn.isVisible()) {
          await countBtn.click();
          await snapScrolledDialog(page, "inventario-conteo", viewport);
          await page.keyboard.press("Escape");
        }
      });

      // Compras — revisión con PDF (mock IA: puede fallar; igual capturamos la hoja)
      await step("compras-pdf", async () => {
      const mockExtraction = {
        documentType: "factura",
        supplierNit: null,
        supplierName: "Proveedor evidencia",
        supplierInvoiceNumber: "EV-001",
        issueDate: "2026-12-01",
        currency: "COP",
        lines: [
          {
            description: "Línea de prueba para scroll en revisión de factura",
            quantity: 2,
            unit: "un",
            unitPriceCents: 100_000,
            lineTotalCents: 238_000,
            unitPriceTaxBasis: "net",
            lineTotalTaxBasis: "gross",
            taxPct: "19",
            confidence: 0.9,
          },
        ],
        invoiceSubtotalCents: 200_000,
        invoiceTaxCents: 38_000,
        invoiceTotalCents: 238_000,
        invoiceIncCents: null,
        retefuenteCents: null,
        reteIvaCents: null,
        reteIcaCents: null,
        confidence: 0.9,
      };
      const matchPayload = {
        supplier: { kind: "suggest_create", name: "Proveedor evidencia", nit: null },
        lines: [
          {
            lineIndex: 0,
            description: "Línea de prueba para scroll en revisión de factura",
            qty: 2,
            unit: "un",
            lowConfidence: false,
            ingredient: { kind: "suggest_create", name: "Línea de prueba para scroll en revisión de factura" },
            suggestedPresentation: null,
          },
        ],
        computedTotalCents: 238_000,
      };
      await page.route("**/api/operator/purchase-invoices**", async (route) => {
        const url = route.request().url();
        if (route.request().method() === "POST" && url.endsWith("/purchase-invoices")) {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              uploadId: "evidence-upload",
              fileUrl: "/uploads/factura-evidence.pdf",
              extraction: mockExtraction,
              match: matchPayload,
            }),
          });
          return;
        }
        if (route.request().method() === "GET" && url.includes("/purchase-invoices/evidence-upload")) {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              uploadId: "evidence-upload",
              fileUrl: "/uploads/factura-evidence.pdf",
              extraction: mockExtraction,
              match: matchPayload,
            }),
          });
          return;
        }
        await route.continue();
      });
      await page.route("**/uploads/factura-evidence.pdf", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/pdf",
          body: readFileSync(samplePdfPath),
        });
      });

      await page.goto("/operator/compras");
      const uploadBtn = page.getByRole("button", { name: tErp.invUploadButton, exact: true });
      if (await uploadBtn.isVisible().catch(() => false)) {
        await uploadBtn.click();
      }
      const fileInput = page.locator('input[type="file"]').last();
      if (await fileInput.count()) {
        await fileInput.setInputFiles(samplePdfPath);
        await page.waitForTimeout(2500);
      }
      await page
        .getByRole("dialog", { name: tErp.invReviewTitle })
        .waitFor({ state: "visible", timeout: 120_000 })
        .catch(() => {});
      const pdfFrame = page.locator('iframe, embed, object').first();
      if (await pdfFrame.isVisible().catch(() => false)) {
        const box = await pdfFrame.boundingBox();
        if (box) {
          writeFileSync(
            join(SCRATCH_COMPRAS, `visor-pdf-height-${viewport.tag}.json`),
            JSON.stringify({ heightPx: Math.round(box.height), viewport }, null, 2),
          );
        }
      }
      await snapScrolledDialog(page, "compras-revision-factura", viewport, 520);
      const expand = page.getByRole("button", { name: tErp.invReviewPreviewExpand, exact: true });
      if (await expand.isVisible().catch(() => false)) {
        await expand.click();
        await page.waitForTimeout(400);
        await snapScrolledDialog(page, "compras-pdf-ampliado", viewport, 200);
        const collapse = page.getByRole("button", { name: tErp.invReviewPreviewCollapse, exact: true });
        if (await collapse.isVisible().catch(() => false)) {
          await collapse.click();
          await page.waitForTimeout(300);
          await snapScrolledDialog(page, "compras-pdf-contraido", viewport, 200);
        }
      }

      await page.keyboard.press("Escape");
      });

      await ctx.close();

      // Menú público
      await step("menu-pickup", async () => {
      const menuCtx = await browser.newContext({ baseURL: application.origin });
      const menuPage = await menuCtx.newPage();
      await menuPage.goto("/t/casa-teresita/menu");
      const pickup = menuPage.getByRole("button", { name: /Recoger|Pickup|llevar/i }).first();
      if (await pickup.isVisible().catch(() => false)) {
        await pickup.click();
        await snapScrolledDialog(menuPage, "menu-pickup", viewport);
      }
      await menuCtx.close();
      });

      // Admin
      await step("admin-dialog", async () => {
      const adminCtx = await browser.newContext({ baseURL: application.origin });
      const adminPage = await adminCtx.newPage();
      await login(adminPage, ADMIN_EMAIL, "/admin/restaurants");
      await adminPage.goto("/admin/restaurants");
      await adminPage.getByRole("link", { name: /Teresita|Casa/i }).first().click({ timeout: 30_000 });
      const danger = adminPage.getByRole("button", { name: /Eliminar|peligro|Reset/i }).first();
      if (await danger.isVisible().catch(() => false)) {
        await danger.click();
        await snapScrolledDialog(adminPage, "admin-delete-restaurant", viewport);
      }
      await adminCtx.close();
      });

      // Mesero
      await step("mesero-dialog", async () => {
      const meseroCtx = await browser.newContext({ baseURL: application.origin });
      const meseroPage = await meseroCtx.newPage();
      await login(meseroPage, EMAIL, "/mesero");
      await meseroPage.goto("/mesero");
      const yo = meseroPage.getByRole("link", { name: /Yo|Perfil|Turno/i }).first();
      if (await yo.isVisible().catch(() => false)) {
        await yo.click();
        const openSheet = meseroPage.getByRole("button").filter({ hasText: /cerrar|turno|propina/i }).first();
        if (await openSheet.isVisible().catch(() => false)) {
          await openSheet.click();
          await snapScrolledDialog(meseroPage, "mesero-yo-dialogo", viewport);
        }
      }
      await meseroCtx.close();
      });
    });
  });
}

test.afterAll(async () => {
  await db.$disconnect();
});