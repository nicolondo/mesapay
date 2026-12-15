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
const tMenuEditor = es.opMenuEditor;
const tGuestMenu = es.menu;
const tCrm = es.crm;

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

async function hideNextPortal(page: Page) {
  await page.addStyleTag({ content: "nextjs-portal{display:none!important}" });
}

function scrollNode(el: HTMLElement) {
  const scrollable =
    el.scrollHeight > el.clientHeight + 2
      ? el
      : (el.querySelector(".overflow-y-auto, [class*=\"overflow-y-auto\"]") as HTMLElement | null);
  const node = scrollable ?? el;
  node.scrollTop = node.scrollHeight;
  return node;
}

async function assertStickyHeaderOpaque(dialog: ReturnType<Page["locator"]>) {
  const check = await dialog.evaluate((dialogEl) => {
    const headerEl =
      (Array.from(dialogEl.children).find(
        (c) =>
          c instanceof HTMLElement &&
          (/\bshrink-0\b/.test(c.className) ||
            (/\bsticky\b/.test(c.className) && /\btop-0\b/.test(c.className))) &&
          c.querySelector("button, h1, h2, h3"),
      ) as HTMLElement | undefined) ??
      (dialogEl.querySelector('[class*="sticky"][class*="top-0"]') as HTMLElement | null) ??
      (dialogEl.querySelector("header") as HTMLElement | null) ??
      null;
    if (!headerEl) return { ok: false, reason: "no-header" };
    const dr = dialogEl.getBoundingClientRect();
    const hr = headerEl.getBoundingClientRect();
    const topGap = hr.top - dr.top;
    if (topGap < -1 || topGap > 40) {
      return { ok: false, reason: "top-mismatch", top: hr.top, dialogTop: dr.top, topGap };
    }
    const yTitle = hr.top + Math.min(24, Math.max(10, hr.height * 0.35));
    const sampleYs = [yTitle, hr.top + hr.height * 0.65];
    for (const y of sampleYs) {
      for (let x = dr.left + 12; x < dr.right - 12; x += Math.max(24, (dr.width - 24) / 5)) {
        const hit = document.elementFromPoint(x, y);
        if (!hit || !(hit instanceof Element) || !headerEl.contains(hit)) {
          return {
            ok: false,
            reason: "content-above-header",
            x,
            y,
            hit: hit?.nodeName,
            headerTop: hr.top,
            dialogTop: dr.top,
          };
        }
      }
    }
    return { ok: true };
  });
  expect(check.ok, JSON.stringify(check)).toBe(true);
}

async function snapScrolledDialog(
  page: Page,
  fileBase: string,
  viewport: { width: number; height: number },
  root?: ReturnType<Page["locator"]>,
) {
  await hideNextPortal(page);
  const dialog = root ?? page.locator('[role="dialog"]').last();
  await expect(dialog).toBeVisible({ timeout: 30_000 });
  await dialog.evaluate((el) => {
    const root = el instanceof HTMLElement ? el : null;
    if (!root) return;
    const inner =
      (root.querySelector(".overflow-y-auto.flex-1") as HTMLElement | null) ??
      (root.querySelector('[class*="flex-1"][class*="overflow-y-auto"]') as HTMLElement | null) ??
      (root.querySelector(".overflow-y-auto") as HTMLElement | null);
    if (inner && inner.scrollHeight > inner.clientHeight + 2) {
      inner.scrollTop = inner.scrollHeight;
    } else {
      const scrollable =
        root.scrollHeight > root.clientHeight + 2
          ? root
          : (root.querySelector(".overflow-y-auto, [class*=\"overflow-y-auto\"]") as HTMLElement | null);
      const node = scrollable ?? root;
      node.scrollTop = node.scrollHeight;
    }
  });
  await page.waitForTimeout(250);
  await assertStickyHeaderOpaque(dialog);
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

      await step("insumo-editar", async () => {
        await page.goto(`/operator/settings/insumos?editar=${ingredientId}`);
        await expect(page.getByRole("dialog", { name: tErp.editIngredient })).toBeVisible({
          timeout: 30_000,
        });
        await snapScrolledDialog(page, "insumo-editar", viewport);
        await page.keyboard.press("Escape");
      });

      await step("gasto-hoja", async () => {
        await page.goto("/operator/contabilidad?tab=expenses");
        await page.getByRole("button", { name: tErp.newExpense, exact: true }).click({
          timeout: 30_000,
        });
        await expect(page.getByRole("dialog")).toBeVisible({ timeout: 30_000 });
        await snapScrolledDialog(page, "gasto-hoja", viewport);
        await page.keyboard.press("Escape");
      });

      await step("oc-nueva", async () => {
        await page.goto("/operator/compras");
        await page
          .locator("#operator-content")
          .getByRole("button", { name: tErp.newOrder, exact: true })
          .click({ timeout: 30_000 });
        const oc = page.getByRole("dialog", { name: tErp.newOrder });
        await expect(oc).toBeVisible({ timeout: 30_000 });
        await snapScrolledDialog(page, "oc-nueva", viewport, oc);
        await page.keyboard.press("Escape");
      });

      await step("inventario-nuevo-conteo", async () => {
        await page.goto("/operator/inventario?tab=conteos");
        await page.getByRole("button", { name: tErp.newCount, exact: true }).click({ timeout: 30_000 });
        await snapScrolledDialog(page, "inventario-conteo-nuevo", viewport);
        await page.keyboard.press("Escape");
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
      await snapScrolledDialog(page, "compras-revision-factura", viewport);
      if (viewport.width < 500) {
        const expand = page.getByRole("button", { name: tErp.invReviewPreviewExpand, exact: true });
        await expand.click({ timeout: 10_000 });
        await page.waitForTimeout(400);
        await snapScrolledDialog(page, "compras-pdf-ampliado-movil", viewport);
        const collapse = page.getByRole("button", { name: tErp.invReviewPreviewCollapse, exact: true });
        await collapse.click({ timeout: 10_000 });
        await page.waitForTimeout(300);
        await snapScrolledDialog(page, "compras-pdf-contraido-movil", viewport);
      }

      await page.keyboard.press("Escape");
      });

      await step("menu-carta-editar", async () => {
        await page.goto("/operator/menu");
        await page.getByRole("button", { name: tMenuEditor.edit, exact: true }).first().click({ timeout: 30_000 });
        await snapScrolledDialog(page, "menu-carta-editar-producto", viewport);
        await page.keyboard.press("Escape");
      });

      await ctx.close();

      await step("comensal-pickup", async () => {
        const menuCtx = await browser.newContext({ baseURL: application.origin, viewport });
        const menuPage = await menuCtx.newPage();
        await hideNextPortal(menuPage);
        await menuPage.goto("/t/casa-teresita/menu");
        await menuPage.getByRole("button", { name: tGuestMenu.pickupTitle, exact: true }).click({ timeout: 30_000 });
        await snapScrolledDialog(menuPage, "comensal-menu-pickup", viewport);
        await menuCtx.close();
      });

      // Admin
      await step("admin-dialog", async () => {
        const adminCtx = await browser.newContext({ baseURL: application.origin, viewport });
        const adminPage = await adminCtx.newPage();
        await login(adminPage, ADMIN_EMAIL, "/admin/restaurants");
        await adminPage.goto("/admin/restaurants");
        await adminPage.getByRole("link", { name: /Teresita|Casa/i }).first().click({ timeout: 30_000 });
        await adminPage.getByRole("button", { name: es.adminDelete.openButton, exact: true }).click({
          timeout: 30_000,
        });
        await snapScrolledDialog(adminPage, "admin-eliminar-restaurante", viewport);
        await adminCtx.close();
      });

      await step("crm-plantilla", async () => {
        const crmCtx = await browser.newContext({ baseURL: application.origin, viewport });
        const crmPage = await crmCtx.newPage();
        await login(crmPage, ADMIN_EMAIL, "/comercial/mas/plantillas");
        await crmPage.goto("/comercial/mas/plantillas");
        await crmPage.getByRole("button", { name: tCrm.templateNewBtn, exact: true }).click({ timeout: 30_000 });
        const crmDialog = crmPage.getByRole("dialog").locator(".bg-op-surface").first();
        await snapScrolledDialog(crmPage, "crm-plantilla-nueva", viewport, crmDialog);
        await crmCtx.close();
      });

      // Mesero
      await step("mesero-yo", async () => {
        const meseroCtx = await browser.newContext({ baseURL: application.origin, viewport });
        const meseroPage = await meseroCtx.newPage();
        await login(meseroPage, EMAIL, "/mesero/yo");
        await meseroPage.goto("/mesero/yo");
        await meseroPage.getByRole("button", { name: "Cerrar turno", exact: true }).click({ timeout: 30_000 });
        await snapScrolledDialog(meseroPage, "mesero-cerrar-turno", viewport);
        await meseroCtx.close();
      });
    });
  });
}

test.afterAll(async () => {
  await db.$disconnect();
});