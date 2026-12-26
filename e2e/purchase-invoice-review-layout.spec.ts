// «Revisar factura» legible en un portátil de pantalla baja (queja del dueño:
// «esta página quedó peor que la que teníamos antes, no deja ver bien la
// información»). Una factura real de licores y abarrotes: 30 líneas, 26
// insumos nuevos (3 pares que «parecen el mismo»), 4 líneas por decidir
// frente a insumos parecidos y un total que no cuadra con la factura.
//
// Mide lo que el dueño ve: el alto útil con scroll para las líneas y las
// decisiones (sin lo que tapan la cabecera y el pie fijos) frente al alto de la
// ventana, cuántas decisiones se ven a la vez, y recorre todas hasta guardar.
//
// La lectura de la factura (OCR) se simula con una carga YA leída y guardada;
// el emparejamiento, el catálogo y la confirmación usan la API y la base
// aislada de verdad. La recomendación de la IA se simula: nunca la IA real.
//
// REVIEW_LAYOUT_SHOTS_DIR=<dir> guarda capturas por tamaño de ventana.
// REVIEW_LAYOUT_MEASURE_ONLY=1 solo mide y captura (para la versión anterior).
import { test, expect, type Page, type Locator } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import es from "../messages/es.json";

const application = new URL(process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3300");
const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
test.skip(
  !["localhost", "127.0.0.1"].includes(application.hostname)
    || !["localhost", "127.0.0.1"].includes(database.hostname)
    || !/^\/mesapay_.*(?:test|validation)$/.test(database.pathname),
  "Requiere app y base locales aisladas",
);
test.setTimeout(240_000);
test.use({ actionTimeout: 15_000, navigationTimeout: 60_000 });

const db = new PrismaClient();
const t = es.opErp;
const SHOTS = process.env.REVIEW_LAYOUT_SHOTS_DIR;
const MEASURE_ONLY = process.env.REVIEW_LAYOUT_MEASURE_ONLY === "1";
const tenants: string[] = [];

test.afterAll(async () => {
  for (const restaurantId of tenants) {
    await db.stockMovement.deleteMany({ where: { restaurantId } });
    await db.purchaseOrder.deleteMany({ where: { restaurantId } });
    await db.supplierInvoiceAlias.deleteMany({ where: { supplier: { restaurantId } } });
    await db.purchaseInvoiceUpload.deleteMany({ where: { restaurantId } });
    await db.ingredient.deleteMany({ where: { restaurantId } });
    await db.supplier.deleteMany({ where: { restaurantId } });
    await db.user.deleteMany({ where: { restaurantId } });
    await db.restaurant.deleteMany({ where: { id: restaurantId } });
  }
  await db.$disconnect();
});

/** Ventanas bajas de portátil (alto útil del navegador) donde se exige el 60 %. */
const LOW = [
  { width: 1366, height: 625 },
  { width: 1280, height: 600 },
  { width: 1536, height: 730 },
  { width: 1024, height: 700 },
];
const MOBILE = { width: 390, height: 800 };
/** 1366×768 con zoom del navegador (110 %, 125 %, 150 %): el alto útil en píxeles CSS. */
const ZOOM = [
  { width: 1242, height: 698 },
  { width: 1093, height: 614 },
  { width: 911, height: 512 },
];
/** Celular apaisado y uno muy chico. */
const ODD = [
  { width: 844, height: 390 },
  { width: 667, height: 375 },
  { width: 320, height: 568 },
];
const TALL = [
  { width: 1920, height: 950 },
  { width: 820, height: 1100 },
];

/** Una línea de la factura: descripción, cantidad, unidad, valor unitario (pesos) e IVA. */
type Line = [description: string, qty: number, unit: string, unitPesos: number, taxPct: number];
// 4 por decidir (parecidos a insumos del catálogo), 26 nuevos (3 pares que
// parecen el mismo) y nombres largos de licor como los de una factura real.
const LINES: Line[] = [
  ["ANGELICA ZAPATA MALBEC 750 ML", 6, "un", 98_500, 19],
  ["AGUARDIENTE SIN AZUCAR 750 ML", 24, "un", 42_900, 19],
  ["AGUARDIENTE SIN AZU 750 ML", 12, "un", 42_900, 19],
  ["WHISKY OLD PARR 12 AÑOS 750 ML", 1, "un", 189_900, 19],
  ["TEQUILA JOSE CUERVO ESPECIAL REPOSADO 750 ML", 1, "un", 112_400, 19],
  ["GINEBRA TANQUERAY LONDON DRY 700 ML", 3, "un", 134_000, 19],
  ["VODKA ABSOLUT AZUL 700 ML", 4, "un", 79_900, 19],
  ["SERVILLETAS DE MESA", 10, "un", 6_800, 19],
  ["RON VIEJO DE CALDAS TRADICIONAL 750 ML", 12, "un", 46_500, 19],
  ["RON VIEJO DE CALDAS TRADICONAL 750 ML", 6, "un", 46_500, 19],
  ["CERVEZA CLUB COLOMBIA DORADA 330 ML", 48, "un", 3_150, 19],
  ["CERVEZA AGUILA LIGHT LATA 330 ML", 48, "un", 2_700, 19],
  ["AGUA CON GAS 600 ML", 24, "un", 2_300, 19],
  ["SODA BRETAÑA 300 ML", 24, "un", 2_100, 19],
  ["GASEOSA GINGER ALE 350 ML", 24, "un", 2_400, 19],
  ["QUESO AZUL X KG", 12.5, "kg", 98_000, 0],
  ["JUGO DE NARANJA NATURAL 1 LT", 6, "un", 9_800, 19],
  ["PIMIENTA GUAYABITA", 1, "kg", 38_000, 5],
  ["PIMIENTA GUAYAVITA", 1, "kg", 38_000, 5],
  // Cifras extremas válidas (R3): 123456789 g a $0,01 y 123456.789 kg.
  ["AZUCAR BLANCA X KG", 123456789, "g", 0.01, 0],
  ["SAL MARINA X KG", 123456.789, "kg", 1, 5],
  ["ACEITE DE GIRASOL 3 LT", 2, "un", 36_500, 19],
  ["LIMONES TAHITI X KG", 1250, "g", 10, 19],
  ["ARROZ BLANCO X KG", 10, "kg", 4_100, 0],
  // Un valor UNITARIO de 13 caracteres (los importes se guardan en centavos
  // en entero de 32 bits: hasta $21.474.836,47): 11,109,805.44.
  ["HIELO EN CUBOS BOLSA 2 KG", 1, "un", 11_109_805.44, 0],
  ["HUEVOS AA X 30", 2, "un", 18_900, 0],
  ["BOLSA BASURA NEGRA 90X110", 4, "un", 12_300, 19],
  ["TOALLA DE COCINA X 6", 3, "un", 14_200, 19],
  ["AMARGO DE ANGOSTURA 200 ML", 2, "un", 52_000, 19],
  ["SIROPE DE GOMA 750 ML", 3, "un", 18_400, 19],
];
/** La factura imprime $12.345 más de lo que suman sus líneas: hay que revisarla. */
const PRINTED_EXTRA_CENTS = 1_234_500;

type Viewport = { width: number; height: number };
type Measure = {
  viewport: string; dialog: number; header: number; footer: number; useful: number; ratio: number;
  nestedScrollers: number; visibleItems: number | null; horizontalOverflow: boolean;
  /** Nombres de insumos nuevos que no caben en su campo. */
  truncatedNames: string[];
  /** Campos, números y nombres de las líneas que no caben en su caja. */
  clipped: string[];
  /** Lo que sobra en la raíz del diálogo (debe ser 0). */
  rootOverflow: number;
  /** Importes, chips y botones de la cabecera y el pie partidos en dos líneas. */
  wrapped: string[];
};

async function setup(page: Page, options: { adminOnlyCharge?: boolean; membershipDueSoon?: boolean } = {}) {
  page.setDefaultTimeout(15_000);
  const token = randomUUID();
  const password = `Rev-${token}`;
  const headers = { "x-real-ip": `127.3.${parseInt(token.slice(0, 2), 16)}.${parseInt(token.slice(2, 4), 16)}` };
  await page.setExtraHTTPHeaders(headers);
  const restaurant = await db.restaurant.create({ data: {
    name: "Bar La Esquina (prueba)", slug: `revisar-factura-${token}`,
    enabledModules: ["inventory", "purchasing"], purchaseIvaDeductible: false,
    adminOnlyCharge: options.adminOnlyCharge === true,
    // Plan pagado que vence en 2 días: la franja «tu suscripción está por vencer».
    ...(options.membershipDueSoon ? { plan: "basic" as const, periodEndsAt: new Date(Date.now() + 2 * 86_400_000) } : {}),
  } });
  tenants.push(restaurant.id);
  const user = await db.user.create({ data: {
    email: `revisar-factura-${token}@example.test`, passwordHash: await bcrypt.hash(password, 4),
    role: "operator", restaurantId: restaurant.id,
  } });
  const supplier = await db.supplier.create({ data: { restaurantId: restaurant.id, name: "Distribuidora Licores del Valle", taxId: "900555111" } });
  const make = (name: string, measureKind: "mass" | "volume" | "count", active = true) =>
    db.ingredient.create({ data: { restaurantId: restaurant.id, name, measureKind, active } });
  const wine = await make("Vino Angelica Zapata Malbec", "count");
  await make("Angelica Zapata Malbec 375 ml", "count");
  const blue = await make("Queso azul", "mass", false);
  const napkin = await make("Servilleta de mesa", "count");
  const lemon = await make("Limón tahití", "mass");
  await make("Huevo Rojo", "count");

  let nextOcr: unknown = null;
  await page.route(/^https?:\/\//, (route) => (
    ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort()
  ));
  // La imagen de la factura: un documento sintético con sus líneas (portrait).
  await page.route("**/review-invoice.png", (route) => route.fulfill({
    contentType: "image/svg+xml",
    body: invoiceSvg(),
  }));
  await page.route("**/api/operator/purchase-invoices", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const response = nextOcr;
    nextOcr = null;
    await route.fulfill({ json: response });
  });
  // Recomendación simulada para las líneas por decidir: nunca la IA real.
  await page.route("**/candidates-ai", (route) => route.fulfill({ json: { decisions: [
    { sourceLineIndex: 0, verdict: "same", ingredientId: wine.id, confidence: "medium", reason: "Mismo vino; la factura añade el tamaño." },
  ] } }));
  // Canal de eventos del comercio, simulado: «Pidieron la cuenta» llega
  // cuando la prueba lo pide (el navegador se reconecta cada 300 ms).
  let billRequest: unknown = null;
  await page.route("**/api/tenant/*/events", (route) => {
    const event = billRequest;
    billRequest = null;
    return route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      body: `retry: 300\n\n${event ? `data: ${JSON.stringify(event)}\n\n` : ""}`,
    });
  });
  function requestBill(tableNumber: number) {
    billRequest = { type: "order.bill_requested", orderId: randomUUID(), shortCode: "AB12", tableNumber, source: "diner" };
  }
  const csrf = await (await page.request.get("/api/auth/csrf")).json();
  const login = await page.request.post("/api/auth/callback/credentials", {
    headers: { ...headers, "X-Auth-Return-Redirect": "1" },
    form: { csrfToken: csrf.csrfToken, email: user.email, password, callbackUrl: `${application.origin}/operator/compras` },
  });
  expect(login.ok()).toBe(true);

  async function openInvoice(options: { lines?: Line[]; extraCents?: number; fileUrl?: string; keepPage?: boolean } = {}) {
    const lines = (options.lines ?? LINES).map(([description, quantity, unit, unitPesos, taxPct]) => ({
      description, quantity, unit, unitPriceCents: Math.round(unitPesos * 100), lineTotalCents: Math.round(unitPesos * 100 * quantity),
      taxPct: String(taxPct), confidence: 1, lineTotalTaxBasis: "net" as const, unitPriceTaxBasis: "net" as const, lineIncCents: 0,
    }));
    const subtotal = lines.reduce((sum, l) => sum + l.lineTotalCents, 0);
    const tax = lines.reduce((sum, l) => sum + Math.round(l.lineTotalCents * Number(l.taxPct) / 100), 0);
    const extraction = {
      documentType: "factura", supplierNit: supplier.taxId, supplierName: supplier.name,
      supplierInvoiceNumber: `FE-${randomUUID().slice(0, 6).toUpperCase()}`, issueDate: "2026-12-20", currency: "COP",
      lines, invoiceSubtotalCents: subtotal, invoiceTaxCents: tax, invoiceTotalCents: subtotal + tax + (options.extraCents ?? PRINTED_EXTRA_CENTS),
      invoiceIncCents: 0, retefuenteCents: 0, reteIvaCents: 0, reteIcaCents: 0, confidence: 1, notes: "",
    };
    const upload = await db.purchaseInvoiceUpload.create({ data: { restaurantId: restaurant.id, fileUrl: options.fileUrl ?? "/review-invoice.png", extraction } });
    const read = await page.request.get(`/api/operator/purchase-invoices/${upload.id}`);
    expect(read.status()).toBe(200);
    const body = await read.json() as { upload: { fileUrl: string; extraction: unknown }; match: { lines: { decision?: string }[] } };
    nextOcr = { uploadId: upload.id, fileUrl: body.upload.fileUrl, extraction: body.upload.extraction, match: body.match };
    if (!options.keepPage) await page.goto("/operator/compras");
    await page.waitForFunction(() => {
      const inputs = document.querySelectorAll("#inv-upload-file");
      return inputs.length === 1 && Object.keys(inputs[0]).some((key) => key.startsWith("__react"));
    });
    // Catálogo cargado (los avisos de parecidos dependen de él).
    const catalog = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/operator/ingredients");
    await page.locator("#inv-upload-file").setInputFiles({ name: "factura.png", mimeType: "image/png", buffer: Buffer.from("ocr") });
    await expect(page.getByRole("heading", { name: t.invReviewTitle, exact: true })).toBeVisible();
    await catalog;
    return { upload, match: body.match };
  }

  return { restaurant, supplier, wine, blue, napkin, lemon, openInvoice, requestBill };
}

function invoiceSvg(): string {
  const rows = LINES.map(([d, q, u, p], i) =>
    `<text x="24" y="${150 + i * 22}" font-size="13">${d}</text><text x="470" y="${150 + i * 22}" font-size="13">${q} ${u}</text>`
    + `<text x="560" y="${150 + i * 22}" font-size="13">$${p.toLocaleString("es-CO")}</text>`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="680" height="900" viewBox="0 0 680 900">`
    + `<rect width="680" height="900" fill="#fff"/><text x="24" y="48" font-size="22" font-weight="bold">DISTRIBUIDORA LICORES DEL VALLE</text>`
    + `<text x="24" y="76" font-size="13">NIT 900555111 · Factura electrónica de venta</text>`
    + `<text x="24" y="124" font-size="12" font-weight="bold">DESCRIPCIÓN</text>${rows}</svg>`;
}

const dialog = (page: Page) => page.getByRole("dialog", { name: t.invReviewTitle, exact: true });

/**
 * Alto útil con scroll: el área visible del cuerpo que desplaza menos lo que
 * tapan sus elementos fijos (pie, barras) de ancho completo. También cuenta
 * las decisiones e insumos nuevos que se ven enteros con el bloque arriba.
 */
async function measure(page: Page, vp: Viewport): Promise<Measure> {
  await page.setViewportSize(vp);
  await page.waitForTimeout(250);
  return page.evaluate(({ title, vp }) => {
    const dialog = document.querySelector<HTMLElement>(`[role="dialog"][aria-label="${title}"]`)!;
    const vh = window.innerHeight;
    const scrolls = (el: HTMLElement) => /(auto|scroll)/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 4;
    const scrollers = [...dialog.querySelectorAll<HTMLElement>("*")].filter(scrolls);
    const body = scrollers.sort((a, b) => b.clientHeight - a.clientHeight)[0]!;
    const usefulArea = () => {
      const r = body.getBoundingClientRect();
      let top = Math.max(0, r.top);
      let bottom = Math.min(vh, r.bottom);
      for (const el of body.querySelectorAll<HTMLElement>("*")) {
        const s = getComputedStyle(el);
        if (s.position !== "sticky") continue;
        const e = el.getBoundingClientRect();
        if (e.height === 0 || e.width < r.width * 0.6) continue;
        if (s.bottom !== "auto" && Math.abs(e.bottom - Math.min(vh, r.bottom)) < 3) bottom = Math.min(bottom, e.top);
        else if (s.top !== "auto" && e.top <= top + 3 && e.bottom > top) top = Math.max(top, e.bottom);
      }
      return { top, bottom };
    };
    body.scrollTop = 0;
    // La raíz del diálogo no desplaza nada (si desplaza, la cabecera se va).
    const rootOverflow = dialog.scrollHeight - dialog.clientHeight;
    const area = usefulArea();
    const box = dialog.getBoundingClientRect();
    const header = dialog.querySelector<HTMLElement>("h2")?.closest<HTMLElement>("div, header");
    // Pie: lo que queda del diálogo debajo del área útil.
    const footer = Math.max(0, Math.round(Math.min(vh, box.bottom) - area.bottom));
    // Decisiones e insumos nuevos visibles a la vez, con el bloque arriba.
    const block = dialog.querySelector<HTMLElement>('[data-testid="new-ingredients-block"]');
    let visibleItems: number | null = null;
    if (block) {
      block.scrollIntoView({ block: "start" });
      const shown = usefulArea();
      visibleItems = [...dialog.querySelectorAll<HTMLElement>(
        '[data-testid="new-ingredients-pair"], [data-testid="new-ingredient-row"], [data-testid="invoice-line-decision"]',
      )].filter((el) => {
        const e = el.getBoundingClientRect();
        return e.height > 0 && e.top >= shown.top - 1 && e.bottom <= shown.bottom + 1;
      }).length;
      body.scrollTop = 0;
    }
    // Nombres completos: el texto del campo cabe sin desplazarse.
    const truncatedNames = [...dialog.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
      '[data-testid="new-ingredient-row"] input[type="text"], [data-testid="new-ingredient-row"] textarea')]
      .filter((input) => input.scrollWidth > input.clientWidth + 1 || input.scrollHeight > input.clientHeight + 1).map((input) => input.value);
    // Ningún campo, número ni nombre de las líneas recortado: los inputs por
    // scrollWidth, los select por el ancho del texto elegido (con la flecha),
    // y los textos de cifras o con «truncate» por su caja.
    (document.activeElement as HTMLElement | null)?.blur();
    const ctx = document.createElement("canvas").getContext("2d")!;
    const clipped: string[] = [];
    const rows = dialog.querySelectorAll<HTMLElement>('[data-testid="invoice-review-line"], [data-testid="new-ingredient-row"]');
    for (const row of rows) {
      for (const field of row.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input:not([type=checkbox]), select")) {
        if (field.offsetParent === null) continue;
        const cs = getComputedStyle(field);
        if (field instanceof HTMLSelectElement) {
          ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
          const text = field.options[field.selectedIndex]?.text ?? "";
          const room = field.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - 20;
          if (ctx.measureText(text).width > room + 0.5) clipped.push(`select «${text}» (${field.getAttribute("aria-label")})`);
        } else if (field.scrollWidth > field.clientWidth + 1) {
          clipped.push(`campo «${field.value}» (${field.getAttribute("aria-label")})`);
        }
      }
      for (const area of row.querySelectorAll<HTMLTextAreaElement>("textarea")) {
        if (area.offsetParent !== null && (area.scrollHeight > area.clientHeight + 1 || area.scrollWidth > area.clientWidth + 1)) {
          clipped.push(`nombre «${area.value}»`);
        }
      }
      for (const el of row.querySelectorAll<HTMLElement>("[data-numeric], .truncate")) {
        if (el.offsetParent !== null && el.scrollWidth > el.clientWidth + 1) clipped.push(`texto «${el.textContent?.trim()}»`);
      }
    }
    // Sin saltos de línea en importes, chips y botones de la cabecera y el pie.
    // Líneas del TEXTO (no de los iconos): fondos distintos de sus rectángulos.
    const lines = (el: Element) => {
      const bottoms = new Set<number>();
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.textContent?.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const r of range.getClientRects()) if (r.width > 0) bottoms.add(Math.round(r.bottom / 4));
      }
      return bottoms.size;
    };
    const headerRow = dialog.querySelector("h2")?.parentElement;
    const footerEl = dialog.querySelector('[data-testid="invoice-review-footer"]');
    const wrapped = [
      ...(headerRow ? [...headerRow.querySelectorAll("button, [role=status]")] : []),
      ...(footerEl ? [...footerEl.querySelectorAll('button, [data-testid="invoice-reconcile-status"] > span, label')] : []),
      // Los títulos fijos de las columnas compactas, uno por línea (p. ej., «INCL.»).
      ...dialog.querySelectorAll("[data-sticky-head] span"),
    ].filter((el) => (el as HTMLElement).offsetParent !== null && lines(el) > 1).map((el) => el.textContent?.trim() ?? "");
    return {
      viewport: `${vp.width}×${vp.height}`,
      dialog: Math.round(Math.min(vh, box.bottom) - Math.max(0, box.top)),
      header: Math.round(header?.getBoundingClientRect().height ?? 0),
      footer,
      useful: Math.round(area.bottom - area.top),
      ratio: Math.round(((area.bottom - area.top) / vh) * 1000) / 1000,
      nestedScrollers: scrollers.length - 1,
      visibleItems,
      horizontalOverflow: dialog.scrollWidth > dialog.clientWidth + 1 || body.scrollWidth > body.clientWidth + 1,
      truncatedNames,
      clipped,
      wrapped,
      rootOverflow,
    };
  }, { title: t.invReviewTitle, vp });
}

function report(rows: Measure[]) {
  const file = process.env.REVIEW_LAYOUT_REPORT;
  const project = test.info().project.name;
  for (const row of rows) {
    console.log(`[medida ${project}] ${JSON.stringify(row)}`);
    if (file) appendFileSync(file, JSON.stringify({ project, ...row }) + "\n");
  }
}

async function shots(page: Page, vp: Viewport) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.setViewportSize(vp);
  await page.waitForTimeout(250);
  const name = `${vp.width}x${vp.height}`;
  const scroller = () => page.evaluate((title) => {
    const d = document.querySelector<HTMLElement>(`[role="dialog"][aria-label="${title}"]`)!;
    const all = [...d.querySelectorAll<HTMLElement>("*")].filter((el) =>
      /(auto|scroll)/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 4);
    const body = all.sort((a, b) => b.clientHeight - a.clientHeight)[0]!;
    body.setAttribute("data-shot-scroller", "1");
  }, t.invReviewTitle);
  await scroller();
  const body = page.locator("[data-shot-scroller]");
  await body.evaluate((el) => { el.scrollTop = 0; });
  await page.screenshot({ animations: "disabled", path: path.join(SHOTS, `${name}-1-inicio.png`) });
  const block = dialog(page).getByTestId("new-ingredients-block");
  if (await block.count()) {
    await block.evaluate((el) => el.scrollIntoView({ block: "start" }));
    await page.screenshot({ animations: "disabled", path: path.join(SHOTS, `${name}-2-insumos-nuevos.png`) });
    // El tema oscuro del panel del operador (data-op-theme).
    await page.evaluate(() => document.documentElement.setAttribute("data-op-theme", "dark"));
    await page.screenshot({ animations: "disabled", path: path.join(SHOTS, `${name}-2-insumos-nuevos-oscuro.png`) });
    await page.evaluate(() => document.documentElement.removeAttribute("data-op-theme"));
  }
  const lines = dialog(page).getByTestId("invoice-review-line");
  if (await lines.count()) {
    await lines.first().evaluate((el) => el.scrollIntoView({ block: "start" }));
    await page.screenshot({ animations: "disabled", path: path.join(SHOTS, `${name}-3-lineas.png`) });
  }
  await body.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await page.screenshot({ animations: "disabled", path: path.join(SHOTS, `${name}-4-final.png`) });
  // «Ver detalle» abierto: la casilla y los botones siguen a la vista.
  const show = dialog(page).getByTestId("invoice-review-footer").getByRole("button", { name: t.invRecShowDetail, exact: true });
  if (await show.count()) {
    await show.click();
    await page.screenshot({ animations: "disabled", path: path.join(SHOTS, `${name}-5-detalle-abierto.png`) });
    await dialog(page).getByTestId("invoice-review-footer").getByRole("button", { name: t.invRecHideDetail, exact: true }).click();
  }
  await body.evaluate((el) => { el.scrollTop = 0; el.removeAttribute("data-shot-scroller"); });
}

/** Clic o toque, según el proyecto (WebKit iPhone usa tap()). */
async function press(locator: Locator) {
  if (test.info().project.use.hasTouch) await locator.tap();
  else await locator.click();
}

test("portátil bajo: el contenido manda, el pie es una franja y se ven varias decisiones", async ({ page }) => {
  const project = test.info().project.name;
  test.skip(project === "tablet", "Escritorio mide todos los tamaños; el celular el suyo");
  const mobile = project === "webkit-mobile";
  const f = await setup(page);
  const { match } = await f.openInvoice();
  // Los datos son los de la queja: 26 nuevos y 4 por decidir.
  const decisions = match.lines.map((l) => l.decision);
  if (!MEASURE_ONLY) {
    expect(decisions.filter((d) => d === "new")).toHaveLength(26);
    expect(decisions.filter((d) => d === "decide")).toHaveLength(4);
    await expect(dialog(page).getByTestId("new-ingredients-pair")).toHaveCount(3);
  }

  const sizes = mobile ? [MOBILE] : [...LOW, ...TALL, ...ZOOM, ...ODD];
  const rows: Measure[] = [];
  for (const vp of sizes) rows.push(await measure(page, vp));
  report(rows);
  const table = dialog(page).getByTestId("invoice-reconcile-detail");
  if (!mobile) {
    // En una ventana alta la tabla completa se ve de entrada; en una baja, no
    // (antes de las capturas, que la abren y cierran).
    await page.setViewportSize(TALL[0]);
    await expect(table).toBeVisible();
    await page.setViewportSize(LOW[0]);
    await expect(table).toHaveCount(0);
  }
  for (const vp of sizes) await shots(page, vp);
  if (MEASURE_ONLY) return;

  for (const row of rows) {
    expect.soft(row.horizontalOverflow, `${row.viewport}: sin desborde horizontal`).toBe(false);
    expect.soft(row.nestedScrollers, `${row.viewport}: un solo scroll principal`).toBe(0);
    // En el celular un nombre de 44 letras no cabe en 390 px (se informa, no se exige).
    if (!mobile) expect.soft(row.truncatedNames, `${row.viewport}: nombres completos`).toEqual([]);
    expect.soft(row.clipped, `${row.viewport}: ninguna cifra, unidad ni nombre recortado`).toEqual([]);
    expect.soft(row.rootOverflow, `${row.viewport}: la raíz del diálogo no desplaza`).toBeLessThanOrEqual(1);
    expect.soft(row.wrapped, `${row.viewport}: sin saltos de línea en importes, chips y botones`).toEqual([]);
  }
  if (mobile) {
    // En el celular el pie tampoco se come la pantalla.
    expect(rows[0].ratio, "390×800: área útil").toBeGreaterThanOrEqual(0.6);
  } else {
    for (const row of rows.slice(0, LOW.length)) {
      expect.soft(row.ratio, `${row.viewport}: área útil ≥ 60 % del alto`).toBeGreaterThanOrEqual(0.6);
      expect.soft(row.header, `${row.viewport}: cabecera compacta`).toBeLessThanOrEqual(60);
    }
    expect(rows[0].visibleItems ?? 0, "1366×625: al menos 5 decisiones/insumos a la vez").toBeGreaterThanOrEqual(5);
    expect(rows.slice(0, LOW.length).every((row) => row.ratio >= 0.6)).toBe(true);
    await page.setViewportSize(LOW[0]);
  }

  // Pie plegado: una franja con el estado y «Ver detalle» para la tabla completa.
  const footer = dialog(page).getByTestId("invoice-review-footer");
  await expect(footer.getByTestId("invoice-reconcile-status")).toContainText(t.invRecPending);
  await expect(table).toHaveCount(0);
  await press(footer.getByRole("button", { name: t.invRecShowDetail, exact: true }));
  await expect(table).toBeVisible();
  await expect(table).toContainText(mobile ? t.invRecInvoiceTotal : t.invRecDifferenceRow);
  await press(footer.getByRole("button", { name: t.invRecHideDetail, exact: true }));
  await expect(table).toHaveCount(0);
  if (mobile) return;

  // La evidencia se puede plegar en escritorio para dar ancho a las líneas.
  const evidence = dialog(page).getByTestId("invoice-evidence");
  await expect(evidence.getByRole("img", { name: t.invReviewImageAlt })).toBeVisible();
  const before = await dialog(page).getByTestId("invoice-review-content").evaluate((el) => el.clientWidth);
  await press(dialog(page).getByRole("button", { name: t.invReviewEvidenceHide, exact: true }));
  await expect(evidence).toBeHidden();
  const after = await dialog(page).getByTestId("invoice-review-content").evaluate((el) => el.clientWidth);
  expect(after).toBeGreaterThan(before + 200);
  // Sin la factura al lado tampoco se recorta nada: a 1366 (filas de una
  // sola fila de controles) y a 1920 (la tabla de una fila por ítem, donde el
  // estado no pisa «Quitar línea»).
  const withoutEvidence = await measure(page, LOW[0]);
  if (SHOTS) {
    await dialog(page).getByTestId("invoice-review-line").first().evaluate((el) => el.scrollIntoView({ block: "start" }));
    await page.screenshot({ animations: "disabled", path: path.join(SHOTS, "1366x625-6-lineas-sin-factura.png") });
  }
  expect(withoutEvidence.clipped, "1366×625 sin factura: nada recortado").toEqual([]);
  const tableMeasure = await measure(page, TALL[0]);
  await expect(dialog(page).getByTestId("invoice-lines-table")).toBeVisible();
  expect(tableMeasure.clipped, "tabla a 1920×950: nada recortado").toEqual([]);
  expect(await statusOverRemove(page), "tabla: el estado no pisa «Quitar línea»").toEqual([]);
  await page.setViewportSize(LOW[0]);
  await press(dialog(page).getByRole("button", { name: t.invReviewEvidenceShow, exact: true }));
  await expect(evidence.getByRole("img", { name: t.invReviewImageAlt })).toBeVisible();

  // «Ver detalle» abierto en ventanas bajas, apaisadas y con zoom: la casilla
  // y los tres botones siguen a la vista y sin tapar.
  for (const vp of [LOW[0], LOW[1], LOW[3], ZOOM[1], ZOOM[2], ...ODD]) {
    await page.setViewportSize(vp);
    const show = footer.getByRole("button", { name: t.invRecShowDetail, exact: true });
    if (await show.count()) await press(show);
    await expect(table).toBeVisible();
    expect(await actionsReachable(page), `${vp.width}×${vp.height} con el detalle abierto`).toEqual([]);
    expect(await clippedTexts(page), `${vp.width}×${vp.height}: nada recortado con el detalle abierto`).toEqual([]);
    await press(footer.getByRole("button", { name: t.invRecHideDetail, exact: true }));
  }
});

test("recorre todas las decisiones con el progreso a la vista y guarda con la casilla", async ({ page }) => {
  test.skip(MEASURE_ONLY, "Solo medición");
  const f = await setup(page);
  if (test.info().project.name === "desktop") await page.setViewportSize(LOW[0]);
  const { upload } = await f.openInvoice();
  const d = dialog(page);
  const progress = d.getByTestId("invoice-review-progress");
  const next = progress.getByRole("button", { name: t.invProgressNext, exact: true });
  await expect(progress).toContainText("7 de 7 decisiones pendientes");
  // El foco entra al diálogo al abrirlo.
  await expect.poll(() => page.evaluate((title) => !!document.activeElement?.closest(`[role="dialog"][aria-label="${title}"]`), t.invReviewTitle)).toBe(true);
  await shotStep(page, "a-progreso");

  // «Siguiente pendiente» avanza en orden: 7 destinos distintos (3 pares,
  // 4 líneas) y vuelve al primero; con el ratón y con el teclado.
  const visited: string[] = [];
  for (let i = 0; i < 8; i++) {
    if (i % 2 === 0) await press(next);
    else { await next.focus(); await page.keyboard.press("Enter"); }
    await expectFocusVisible(page);
    visited.push(await page.evaluate(() => (document.activeElement?.closest("[data-review-pending]") as HTMLElement | null)?.dataset.reviewPending ?? ""));
  }
  expect(new Set(visited.slice(0, 7)).size, visited.join(" ")).toBe(7);
  expect(visited.slice(0, 3).every((id) => id.startsWith("p:"))).toBe(true);
  expect(visited.slice(3, 7).every((id) => id.startsWith("l:"))).toBe(true);
  expect(visited[7]).toBe(visited[0]);

  // Pares que parecen el mismo: uno solo (aguardiente) y dos distintos.
  const pairs = d.getByTestId("new-ingredients-pair");
  await expect(pairs).toHaveCount(3);
  await expect(pairs.first()).toContainText("«Aguardiente sin Azucar 750 ml»");
  await press(pairs.filter({ hasText: "Aguardiente" }).getByRole("button", { name: t.invNewPairOne, exact: true }));
  await expect(pairs).toHaveCount(2);
  await expect(progress).toContainText("6 de 7 decisiones pendientes");
  await press(pairs.filter({ hasText: "Ron" }).getByRole("button", { name: t.invNewPairTwo, exact: true }));
  await press(pairs.filter({ hasText: "Pimienta" }).getByRole("button", { name: t.invNewPairOne, exact: true }));
  await expect(pairs).toHaveCount(0);
  await expect(progress).toContainText("4 de 7 decisiones pendientes");

  // Las 4 líneas por decidir.
  const panels = d.getByTestId("invoice-line-decision");
  await expect(panels).toHaveCount(4);
  await press(next);
  await expectFocusVisible(page);
  await press(panels.filter({ hasText: "ANGELICA" }).getByTestId("invoice-candidate").filter({ hasText: f.wine.name }));
  await press(panels.filter({ hasText: "SERVILLETAS" }).getByTestId("invoice-candidate").filter({ hasText: f.napkin.name }));
  page.once("dialog", (dlg) => void dlg.accept());
  await press(panels.filter({ hasText: "QUESO AZUL" }).getByTestId("invoice-candidate").filter({ hasText: f.blue.name }));
  await expect(panels).toHaveCount(1);
  await press(panels.filter({ hasText: "LIMONES" }).getByTestId("invoice-candidate").filter({ hasText: f.lemon.name }));
  await expect(panels).toHaveCount(0);
  // Se cuentan las líneas nuevas a confirmar, como siempre.
  await expect(progress).toContainText("Confirma 26 líneas como insumos nuevos");
  await expect(d.getByRole("heading", { name: "26 insumos nuevos por crear" })).toBeVisible();
  await shotStep(page, "b-decisiones-resueltas");

  // Siguiente: el botón de crear los insumos nuevos.
  await press(next);
  const create = d.getByTestId("new-ingredients-create");
  await expect(create).toBeFocused();
  await expect(create).toHaveText("Crear estos 26 insumos");
  await press(create);
  await expect(d.getByTestId("new-ingredients-block")).toHaveCount(0);

  // Falta la casilla: el progreso lo dice (nunca «Todo decidido» con
  // Confirmar bloqueado) y «Siguiente pendiente» lleva a ella.
  const ack = d.getByRole("checkbox", { name: t.invRecAckShort });
  await expect(progress).toContainText(t.invProgressAckStep);
  await press(next);
  await expect(ack).toBeFocused();
  await expect(ack).toBeInViewport();

  // Confirmar con la casilla pendiente: lleva a ella y lo explica.
  await press(d.getByRole("button", { name: t.invReviewModeDraft, exact: true }));
  await press(d.getByRole("button", { name: t.invReviewConfirm, exact: true }));
  await expect(d.getByRole("alert").filter({ hasText: t.invRecAckRequired })).toBeVisible();
  await expect(ack).toBeFocused();
  await expect(ack).toBeInViewport();
  expect((await db.purchaseInvoiceUpload.findUniqueOrThrow({ where: { id: upload.id } })).status).toBe("pending");
  await shotStep(page, "c-casilla-pendiente");
  await press(ack);
  await expect(ack).toBeChecked();
  await expect(d.getByRole("alert").filter({ hasText: t.invRecAckRequired })).toHaveCount(0);
  await expect(progress).toContainText(t.invProgressDone);
  if (test.info().project.name === "webkit-mobile") await expect(progress).toBeHidden();

  // R2: dos líneas cambian precio de lista y descuento en pesos sin cambiar
  // ningún total (lista, descuento y neto suman igual): lo enviado cambia,
  // así que la casilla se vuelve a pedir.
  const rowsAll = d.getByTestId("invoice-review-line");
  async function setLine(index: number, name: string, total: string, discount: string) {
    const row = rowsAll.nth(index);
    const details = row.getByRole("button", { name: `Detalles de la línea ${index + 1}`, exact: true });
    if ((await details.getAttribute("aria-expanded")) !== "true") await press(details);
    await row.getByLabel(`${t.invTblLineTotal} · ${name}`, { exact: true }).fill(total);
    const unit = row.getByRole("button", { name: t.discountToggleUnit, exact: true });
    if ((await unit.textContent())?.trim() === "%") await press(unit);
    await row.getByLabel(t.invDiscLineLabel, { exact: true }).fill(discount);
  }
  await setLine(0, f.wine.name, "591000", "100");
  await setLine(1, "Aguardiente sin Azucar 750 ml", "1029600", "200");
  await expect(ack).not.toBeChecked();
  await press(ack);
  await expect(ack).toBeChecked();
  await setLine(0, f.wine.name, "591100", "200");
  await setLine(1, "Aguardiente sin Azucar 750 ml", "1029500", "100");
  await expect(ack).not.toBeChecked();
  await press(ack);
  for (const index of [0, 1]) await press(rowsAll.nth(index).getByRole("button", { name: `Detalles de la línea ${index + 1}`, exact: true }));

  // Mover una retención a otro concepto con el mismo total vuelve a pedir la casilla.
  await d.getByLabel(t.invTaxRetefuente, { exact: true }).fill("500");
  await expect(ack).not.toBeChecked();
  // Con retenciones, la franja dice qué total compara.
  await expect(d.getByTestId("invoice-reconcile-status")).toContainText(`Se compara: ${t.invRecInvoiceTotal}`);
  await press(ack);
  await d.getByLabel(t.invTaxRetefuente, { exact: true }).fill("100");
  await d.getByLabel(t.invTaxReteIva, { exact: true }).fill("400");
  await expect(ack).not.toBeChecked();
  await d.getByLabel(t.invTaxRetefuente, { exact: true }).fill("");
  await d.getByLabel(t.invTaxReteIva, { exact: true }).fill("");
  await press(ack);
  await expect(ack).toBeChecked();

  const response = page.waitForResponse((r) => r.url().endsWith(`/purchase-invoices/${upload.id}/confirm`) && r.request().method() === "POST");
  await press(d.getByRole("button", { name: t.invReviewConfirm, exact: true }));
  const done = await response;
  expect(done.status(), await done.text()).toBe(201);
  await expect(d).toHaveCount(0);
  const saved = await db.purchaseInvoiceUpload.findUniqueOrThrow({ where: { id: upload.id } });
  const order = await db.purchaseOrder.findUniqueOrThrow({ where: { id: saved.purchaseOrderId! }, include: { items: true } });
  expect(order.items).toHaveLength(30);
  // 6 del catálogo + 24 nuevos (aguardiente y pimienta, uno solo cada uno).
  expect(await db.ingredient.count({ where: { restaurantId: f.restaurant.id } })).toBe(6 + 24);
  expect((await db.ingredient.findUniqueOrThrow({ where: { id: f.blue.id } })).active).toBe(true);
  const ids = new Set(order.items.map((i) => i.ingredientId));
  for (const id of [f.wine.id, f.napkin.id, f.blue.id, f.lemon.id]) expect(ids.has(id)).toBe(true);
});

test("el progreso sale de la misma validación de Confirmar: nombres vacíos, pares tras renombrar, avisos que se van", async ({ page }) => {
  test.skip(MEASURE_ONLY, "Solo medición");
  const f = await setup(page);
  if (test.info().project.name === "desktop") await page.setViewportSize(LOW[0]);
  // Total impreso $32 por encima: cabe como ajuste al peso.
  await f.openInvoice({ lines: [["PIMIENTA GUAYABITA", 1, "kg", 38_000, 5], ["ACEITE DE GIRASOL 3 LT", 2, "un", 36_500, 19]], extraCents: 3_200 });
  const d = dialog(page);
  const progress = d.getByTestId("invoice-review-progress");
  const next = progress.getByRole("button", { name: t.invProgressNext, exact: true });
  const rows = d.getByTestId("invoice-review-line");
  await expect(progress).toContainText("Confirma 2 líneas como insumos nuevos");
  // Un nombre vacío en el bloque: pendiente, y «Siguiente pendiente» lleva al campo.
  const names = d.getByTestId("new-ingredient-row").getByLabel(t.invDecideNewName, { exact: true });
  await names.nth(1).fill("");
  await expect(progress).toContainText("1 de 1 decisión pendiente");
  await press(next);
  await expect(names.nth(1)).toBeFocused();
  await names.nth(1).fill("Aceite de girasol 3 l");
  await press(d.getByTestId("new-ingredients-create"));
  await expect(d.getByTestId("new-ingredients-block")).toHaveCount(0);

  // R4: vaciar el nombre FUERA del bloque (en Detalles) también es un
  // pendiente con destino; el aviso de Confirmar se retira al resolverlo.
  await press(rows.nth(0).getByRole("button", { name: "Detalles de la línea 1", exact: true }));
  const firstName = rows.nth(0).getByRole("textbox", { name: new RegExp(`^${t.invReviewNewIngredientName}`) });
  await firstName.fill("");
  await expect(progress).toContainText("1 de 2 decisiones pendientes");
  await press(next);
  await expect(firstName).toBeFocused();
  await firstName.fill("Pimienta Guayabita");
  await press(rows.nth(0).getByRole("button", { name: "Detalles de la línea 1", exact: true }));

  // R7: renombrar una línea confirmada para que se parezca a otra muestra el
  // par, sin devolver ninguna línea al bloque ni mover la edición.
  await press(rows.nth(1).getByRole("button", { name: "Detalles de la línea 2", exact: true }));
  const secondName = rows.nth(1).getByRole("textbox", { name: new RegExp(`^${t.invReviewNewIngredientName}`) });
  await secondName.fill("Pimienta Guayavita");
  await expect(d.getByTestId("new-ingredients-pair")).toHaveCount(1);
  await expect(d.getByTestId("new-ingredient-row")).toHaveCount(0);
  await expect(secondName).toBeFocused();
  await expect(secondName).toBeInViewport();
  await expect(progress).toContainText("1 de 3 decisiones pendientes");
  await press(next);
  await expectFocusVisible(page);
  await press(d.getByTestId("new-ingredients-pair").getByRole("button", { name: t.invNewPairTwo, exact: true }));
  await expect(d.getByTestId("new-ingredients-pair")).toHaveCount(0);
  await expect(d.getByTestId("new-ingredient-row")).toHaveCount(0);

  // Solo falta la casilla: Confirmar avisa; usar el ajuste al peso quita la causa y el aviso.
  await expect(progress).toContainText(t.invProgressAckStep);
  await press(d.getByRole("button", { name: t.invReviewConfirm, exact: true }));
  await expect(d.getByRole("alert").filter({ hasText: t.invRecAckRequired })).toBeVisible();
  await press(d.getByRole("button", { name: /^Usar \+ \$\s?32/ }));
  await expect(d.getByTestId("invoice-reconcile-status")).toContainText(t.invRecAllMatch);
  await expect(d.getByRole("alert").filter({ hasText: t.invRecAckRequired })).toHaveCount(0);
  await expect(progress).toContainText(t.invProgressDone);

  // El aviso de Confirmar por un nombre vacío se retira al escribirlo.
  await f.openInvoice({ lines: [["SAL MARINA", 2, "kg", 3_900, 0]], extraCents: 0 });
  await press(d.getByTestId("new-ingredients-create"));
  await press(d.getByRole("button", { name: "Detalles de la línea 1", exact: true }));
  const salt = d.getByTestId("invoice-review-line").first().getByRole("textbox", { name: new RegExp(`^${t.invReviewNewIngredientName}`) });
  await salt.fill("");
  await press(d.getByRole("button", { name: t.invReviewConfirm, exact: true }));
  await expect(d.getByRole("alert").filter({ hasText: t.invReviewErrNoLineIngredient })).toBeVisible();
  await salt.fill("Sal marina");
  await expect(d.getByRole("alert").filter({ hasText: t.invReviewErrNoLineIngredient })).toHaveCount(0);
  await expect(progress).toContainText(t.invProgressDone);
});

test("la capa de «Ver detalle» nunca tapa el control enfocado", async ({ page }) => {
  test.skip(MEASURE_ONLY || test.info().project.name === "tablet", "Escritorio y celular");
  const f = await setup(page);
  await page.setViewportSize({ width: 667, height: 375 });
  await f.openInvoice();
  const d = dialog(page);
  const detail = d.getByTestId("invoice-reconcile-detail");
  const footer = d.getByTestId("invoice-review-footer");
  await press(footer.getByRole("button", { name: t.invRecShowDetail, exact: true }));
  await expect(detail).toBeVisible();
  // «Siguiente pendiente» cierra la capa antes de llevar el foco.
  await press(d.getByTestId("invoice-review-progress").getByRole("button", { name: t.invProgressNext, exact: true }));
  await expect(detail).toHaveCount(0);
  await expectFocusVisible(page);
  // Con teclado: el foco que entra a las líneas también la cierra.
  await press(footer.getByRole("button", { name: t.invRecShowDetail, exact: true }));
  await expect(detail).toBeVisible();
  await d.getByTestId("invoice-review-content").getByRole("button").first().focus();
  await expect(detail).toHaveCount(0);
  await expectFocusVisible(page);
});

test("sin factura que mostrar no queda un hueco; si no carga, se dice", async ({ page }) => {
  test.skip(MEASURE_ONLY || test.info().project.name !== "desktop", "Escritorio");
  const f = await setup(page);
  await f.openInvoice({ lines: [["SAL MARINA", 2, "kg", 3_900, 0]], fileUrl: "" });
  await expect(dialog(page).getByTestId("invoice-evidence")).toHaveCount(0);
  await expect(dialog(page).getByRole("button", { name: t.invReviewEvidenceHide, exact: true })).toHaveCount(0);
  await page.route("**/missing-invoice.png", (route) => route.fulfill({ status: 404, body: "" }));
  await f.openInvoice({ lines: [["SAL MARINA", 2, "kg", 3_900, 0]], fileUrl: "/missing-invoice.png" });
  await expect(dialog(page).getByTestId("invoice-evidence")).toContainText(t.invReviewEvidenceUnavailable);
});

test("modal de verdad: el fondo es inerte y un clic en el velo no saca el foco (velo → Tab → Enter)", async ({ page }) => {
  test.skip(MEASURE_ONLY || test.info().project.name !== "desktop", "Escritorio");
  const f = await setup(page);
  await f.openInvoice({ lines: [["PIMIENTA GUAYABITA", 1, "kg", 38_000, 5]] });
  const d = dialog(page);
  const inside = () => page.evaluate((title) => !!document.activeElement?.closest(`[role="dialog"][aria-label="${title}"]`), t.invReviewTitle);
  await expect.poll(inside).toBe(true);
  const name = d.getByTestId("new-ingredient-row").getByLabel(t.invDecideNewName, { exact: true });
  await name.fill("Pimienta negra");
  // Lo de detrás es inerte (sus enlaces no reciben foco ni clics).
  expect(await page.evaluate(() => [...document.querySelectorAll("a[href]")]
    .filter((a) => !a.closest('[role="dialog"]')).every((a) => a.closest("[inert]") !== null))).toBe(true);
  // R1: clic en el margen del velo → Tab → Enter: el foco sigue dentro, no se navega y se conserva lo escrito.
  await page.mouse.click(5, 4);
  expect(await inside(), "tras el clic en el velo").toBe(true);
  await page.keyboard.press("Tab");
  expect(await inside(), "tras Tab").toBe(true);
  const url = page.url();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  expect(page.url()).toBe(url);
  await expect(d).toBeVisible();
  await expect(name).toHaveValue("Pimienta negra");
  for (let i = 0; i < 40; i++) {
    await page.keyboard.press(i < 25 ? "Tab" : "Shift+Tab");
    expect(await inside(), `Tab ${i + 1}`).toBe(true);
  }
  // Escape no cierra la revisión ni pregunta nada (como siempre).
  let asked = false;
  page.once("dialog", (dlg) => { asked = true; void dlg.dismiss(); });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
  expect(asked).toBe(false);
  await expect(d).toBeVisible();
  // Si el control enfocado desaparece («Crear este insumo» con teclado), el foco sigue en el diálogo.
  await d.getByTestId("new-ingredients-create").focus();
  await page.keyboard.press("Enter");
  await expect(d.getByTestId("new-ingredients-block")).toHaveCount(0);
  await expect.poll(inside).toBe(true);
  await page.keyboard.press("Escape");
  await expect(d).toBeVisible();
  // Al cerrar, el fondo vuelve a ser utilizable.
  await press(d.getByRole("button", { name: t.cancel, exact: true }).last());
  await expect(d).toHaveCount(0);
  expect(await page.evaluate(() => document.querySelectorAll("[inert]").length)).toBe(0);
});


const bill = es.billAlert;

test("B1: el aviso «Pidieron la cuenta» conserva foco y clics, llegue antes o después de abrir la revisión", async ({ page }) => {
  test.skip(MEASURE_ONLY || test.info().project.name === "tablet", "Escritorio y celular");
  const f = await setup(page, { adminOnlyCharge: true });
  const alert = page.getByRole("alertdialog");
  const inside = () => page.evaluate((title) => !!document.activeElement?.closest(`[role="dialog"][aria-label="${title}"]`), t.invReviewTitle);

  // 1) El aviso ya está en pantalla cuando se abre la revisión.
  f.requestBill(3);
  await f.openInvoice({ lines: [["PIMIENTA GUAYABITA", 1, "kg", 38_000, 5]] });
  await expect(alert).toBeVisible();
  expect(await alert.evaluate((el) => el.closest("[inert]") === null)).toBe(true);
  // Conserva el foco y su «Cerrar» recibe el clic (no la factura de detrás).
  await expect.poll(() => alert.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  const pages = page.context().pages().length;
  await press(alert.getByRole("button", { name: bill.dismiss, exact: true }));
  await expect(alert).toHaveCount(0);
  expect(page.context().pages().length).toBe(pages);
  // Al cerrarlo, el foco vuelve a la revisión.
  await expect.poll(inside).toBe(true);

  // 2) El aviso llega con la revisión abierta: «Ir a cobrar» recibe su propio evento.
  f.requestBill(5);
  await expect(alert).toBeVisible({ timeout: 10_000 });
  await expect.poll(() => alert.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  const popup = page.waitForEvent("popup");
  await press(alert.getByRole("link", { name: bill.charge, exact: true }));
  (await popup).close();
  await expect(alert).toHaveCount(0);
  await expect.poll(inside).toBe(true);

  // R1 sigue cerrada: velo → Tab → Enter no sale de la revisión.
  if (test.info().project.name === "desktop") {
    await page.mouse.click(5, 4);
    await page.keyboard.press("Tab");
    const url = page.url();
    await page.keyboard.press("Enter");
    await page.waitForTimeout(300);
    expect(page.url()).toBe(url);
    expect(await inside()).toBe(true);
  }
  // Al cerrar la revisión no queda nada inerte y el foco vuelve a «Leer factura».
  await press(dialog(page).getByRole("button", { name: t.cancel, exact: true }).last());
  await expect(dialog(page)).toHaveCount(0);
  expect(await page.evaluate(() => document.querySelectorAll("[inert]").length)).toBe(0);
  await expect.poll(() => page.evaluate(() => document.activeElement?.hasAttribute("data-invoice-upload") ?? false)).toBe(true);
});


/** El elemento con el foco está dentro del aviso «Pidieron la cuenta». */
const focusInAlert = (page: Page) => page.evaluate(() => !!document.activeElement?.closest('[role="alertdialog"]'));

test("B1: con el aviso de cuenta encima, el teclado no llega a la revisión (Tab → Shift+Tab → Enter), en los dos órdenes", async ({ page }) => {
  test.skip(MEASURE_ONLY || test.info().project.name !== "desktop", "Teclado de escritorio");
  const f = await setup(page, { adminOnlyCharge: true, membershipDueSoon: true });
  await page.setViewportSize(LOW[0]);
  const alert = page.getByRole("alertdialog");
  const d = dialog(page);
  let posts = 0;
  page.on("request", (r) => { if (r.method() === "POST" && r.url().includes("/confirm")) posts++; });

  async function keysStayInAlert() {
    const url = page.url();
    for (const key of ["Tab", "Shift+Tab", "Tab", "Tab", "Shift+Tab"]) {
      await page.keyboard.press(key);
      expect(await focusInAlert(page), `tras ${key}`).toBe(true);
    }
    // Enter sobre «Cerrar» (el foco vuelve a él) cierra el aviso y nada más.
    await alert.getByRole("button", { name: bill.dismiss, exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(alert).toHaveCount(0);
    expect(page.url()).toBe(url);
    expect(posts).toBe(0);
  }

  // 1) El aviso llega con la revisión abierta y lista para confirmar.
  const { upload } = await f.openInvoice({ lines: [["PIMIENTA GUAYABITA", 1, "kg", 38_000, 5]], extraCents: 0 });
  const name = d.getByTestId("new-ingredient-row").getByLabel(t.invDecideNewName, { exact: true });
  await name.fill("Pimienta negra");
  await press(d.getByTestId("new-ingredients-create"));
  const rowName = d.getByTestId("invoice-review-line").first();
  await press(rowName.getByRole("button", { name: "Detalles de la línea 1", exact: true }));
  const detailsName = rowName.getByRole("textbox", { name: new RegExp(`^${t.invReviewNewIngredientName}`) });
  await detailsName.focus();
  f.requestBill(2);
  await expect(alert).toBeVisible({ timeout: 10_000 });
  await expect.poll(() => focusInAlert(page)).toBe(true);
  // Las franjas del panel (aquí, la suscripción por vencer) quedan detrás e inertes.
  expect(await page.evaluate(() => [...document.querySelectorAll('a[href="/operator/settings/suscripcion"]')]
    .every((a) => a.closest("[inert]") !== null))).toBe(true);
  await keysStayInAlert();
  // Mientras el aviso estuvo encima, la revisión era inerte; ahora ya no.
  // El foco vuelve al control que lo tenía y la revisión sigue intacta.
  await expect(detailsName).toBeFocused();
  await expect(detailsName).toHaveValue("Pimienta negra");
  expect(await d.evaluate((el) => el.closest("[inert]") === null)).toBe(true);
  expect((await db.purchaseInvoiceUpload.findUniqueOrThrow({ where: { id: upload.id } })).status).toBe("pending");
  // Después, la revisión funciona normal: Tab no sale de ella (ni a la franja).
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press(i % 3 === 2 ? "Shift+Tab" : "Tab");
    expect(await page.evaluate((title) => !!document.activeElement?.closest(`[role="dialog"][aria-label="${title}"]`), t.invReviewTitle)).toBe(true);
  }

  // 2) La revisión se abre con el aviso ya presente: el foco se queda en «Cerrar».
  f.requestBill(4);
  await page.goto("/operator/compras");
  await expect(alert).toBeVisible({ timeout: 10_000 });
  await f.openInvoice({ lines: [["SAL MARINA", 2, "kg", 3_900, 0]], extraCents: 0, keepPage: true });
  await expect(alert.getByRole("button", { name: bill.dismiss, exact: true })).toBeFocused();
  await keysStayInAlert();
  await expect.poll(() => page.evaluate((title) => !!document.activeElement?.closest(`[role="dialog"][aria-label="${title}"]`), t.invReviewTitle)).toBe(true);
  await expect(d).toBeVisible();
  await press(d.getByRole("button", { name: t.cancel, exact: true }).last());
  expect(await page.evaluate(() => document.querySelectorAll("[inert]").length)).toBe(0);
  expect(posts).toBe(0);
});

test("B1: en otra pantalla sin revisión, el aviso de cuenta contiene el Tab; Escape, «Cerrar» e «Ir a cobrar» como siempre", async ({ page }) => {
  test.skip(MEASURE_ONLY || test.info().project.name === "tablet", "Escritorio y celular");
  const f = await setup(page, { adminOnlyCharge: true });
  const alert = page.getByRole("alertdialog");
  await page.goto("/operator/orders");
  f.requestBill(7);
  await expect(alert).toBeVisible({ timeout: 10_000 });
  await expect.poll(() => focusInAlert(page)).toBe(true);
  if (!test.info().project.use.hasTouch) {
    for (const key of ["Tab", "Tab", "Shift+Tab", "Shift+Tab", "Shift+Tab"]) {
      await page.keyboard.press(key);
      expect(await focusInAlert(page), `tras ${key}`).toBe(true);
    }
    await page.keyboard.press("Escape");
    await expect(alert).toHaveCount(0);
    f.requestBill(8);
    await expect(alert).toBeVisible({ timeout: 10_000 });
  }
  await press(alert.getByRole("button", { name: bill.dismiss, exact: true }));
  await expect(alert).toHaveCount(0);
  f.requestBill(9);
  await expect(alert).toBeVisible({ timeout: 10_000 });
  const popup = page.waitForEvent("popup");
  await press(alert.getByRole("link", { name: bill.charge, exact: true }));
  (await popup).close();
  await expect(alert).toHaveCount(0);
  expect(await page.evaluate(() => document.querySelectorAll("[inert]").length)).toBe(0);
});

/** Quién recibe el clic en el centro y en los extremos de un control: él mismo. */
async function expectNotCovered(locator: Locator, what: string) {
  const hits = await locator.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const y = r.top + r.height / 2;
    return [r.left + 4, r.left + r.width / 2, r.right - 4].map((x) => {
      const hit = document.elementFromPoint(x, y);
      return hit === el || el.contains(hit) ? "propio" : `${hit?.tagName}.${hit?.getAttribute("data-sticky-head") != null ? "títulos" : hit?.className}`;
    });
  });
  expect(hits, what).toEqual(["propio", "propio", "propio"]);
}

test("B2: «Siguiente pendiente» deja el nombre, la cantidad y la tarifa a la vista, no bajo los títulos fijos", async ({ page }) => {
  test.skip(MEASURE_ONLY || test.info().project.name === "tablet", "Escritorio y celular");
  const f = await setup(page);
  const desktop = test.info().project.name === "desktop";
  if (desktop) await page.setViewportSize(LOW[0]);
  await f.openInvoice({ lines: [
    ["PIMIENTA GUAYABITA", 1, "kg", 38_000, 5], ["SAL MARINA", 2, "kg", 3_900, 0], ["CERVEZA CLUB COLOMBIA", 24, "un", 3_150, 19],
    ["AGUA CON GAS", 24, "un", 2_300, 19], ["SODA BRETAÑA", 24, "un", 2_100, 19],
  ], extraCents: 0 });
  const d = dialog(page);
  const next = d.getByTestId("invoice-review-progress").getByRole("button", { name: t.invProgressNext, exact: true });
  // Confirmar con el bloque pendiente lleva el foco al nombre (como en main), a la vista.
  await press(d.getByRole("button", { name: t.invReviewConfirm, exact: true }));
  const firstNew = d.getByTestId("new-ingredient-row").first().getByLabel(t.invDecideNewName, { exact: true });
  await expect(firstNew).toBeFocused();
  await expectNotCovered(firstNew, "nombre en el bloque");
  await press(d.getByTestId("new-ingredients-create"));
  const rows = d.getByTestId("invoice-review-line");
  // Nombre vacío en Detalles de la línea 4.
  await press(rows.nth(3).getByRole("button", { name: "Detalles de la línea 4", exact: true }));
  const name = rows.nth(3).getByRole("textbox", { name: new RegExp(`^${t.invReviewNewIngredientName}`) });
  await name.fill("");
  await d.getByTestId("invoice-review-content").evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await press(next);
  await expect(name).toBeFocused();
  await expectNotCovered(name, "nombre");
  await name.fill("Agua con gas");
  await press(rows.nth(3).getByRole("button", { name: "Detalles de la línea 4", exact: true }));
  // Cantidad vacía (línea 2) y tarifa sin elegir (línea 3): «completa los datos».
  await rows.nth(1).getByLabel(`${t.invTblQty} · Sal Marina`, { exact: true }).fill("");
  await rows.nth(2).getByLabel(`${t.fieldTaxPct} · Cerveza Club Colombia`, { exact: true }).selectOption("");
  await d.getByTestId("invoice-review-content").evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(d.getByTestId("invoice-review-progress")).toContainText(t.invProgressFixStep);
  await press(next);
  const qty = rows.nth(1).getByLabel(`${t.invTblQty} · Sal Marina`, { exact: true });
  await expect(qty).toBeFocused();
  await expectNotCovered(qty, "cantidad");
  await press(next);
  const rate = rows.nth(2).getByLabel(`${t.fieldTaxPct} · Cerveza Club Colombia`, { exact: true });
  await expect(rate).toBeFocused();
  await expectNotCovered(rate, "tarifa");
  if (desktop) {
    // También en la tabla de una fila por ítem (1600×730, sin la factura al lado).
    await page.setViewportSize({ width: 1600, height: 730 });
    await press(d.getByRole("button", { name: t.invReviewEvidenceHide, exact: true }));
    await expect(d.getByTestId("invoice-lines-table")).toBeVisible();
    await d.getByTestId("invoice-review-content").evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await press(next);
    await expect(qty).toBeFocused();
    await expectNotCovered(qty, "cantidad en la tabla");
    await press(d.getByRole("button", { name: t.invReviewEvidenceShow, exact: true }));
  }
});

test("B3: mientras se guarda, nada del pie ni de la capa del detalle se puede cambiar", async ({ page }) => {
  test.skip(MEASURE_ONLY || test.info().project.name !== "desktop", "Escritorio");
  const f = await setup(page);
  await page.setViewportSize(LOW[0]);
  // $32 por encima: cabe como ajuste al peso.
  const { upload } = await f.openInvoice({ lines: [["ACEITE DE GIRASOL 3 LT", 2, "un", 36_500, 19]], extraCents: 3_200 });
  const d = dialog(page);
  await press(d.getByTestId("new-ingredients-create"));
  await press(d.getByRole("button", { name: /^Usar \+ \$\s?32/ }));
  const footer = d.getByTestId("invoice-review-footer");
  await press(footer.getByRole("button", { name: t.invRecShowDetail, exact: true }));
  const clear = d.getByRole("button", { name: t.invRecClearRounding, exact: true });
  await expect(clear).toBeEnabled();
  // La respuesta se retiene: «Creando orden…» a la vista.
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(`**/purchase-invoices/${upload.id}/confirm`, async (route) => { await held; await route.continue(); });
  await press(d.getByRole("button", { name: t.invReviewConfirm, exact: true }));
  await expect(d.getByRole("button", { name: t.invReviewConfirming, exact: true })).toBeVisible();
  await expect(clear).toBeDisabled();
  for (const button of await footer.getByRole("button").all()) await expect(button).toBeDisabled();
  release();
  await expect(d).toHaveCount(0);
});

/** En la tabla, filas cuyo estado se superpone con «Quitar línea». */
async function statusOverRemove(page: Page): Promise<string[]> {
  return page.evaluate((remove) => [...document.querySelectorAll<HTMLElement>('[data-testid="invoice-lines-table"] tbody tr:first-child')]
    .flatMap((tr) => {
      const button = tr.querySelector<HTMLElement>(`button[aria-label="${remove}"]`);
      const chip = tr.querySelector<HTMLElement>("td:nth-last-child(2) span span");
      if (!button || !chip) return [];
      const a = chip.getBoundingClientRect();
      const b = button.getBoundingClientRect();
      return a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom ? [chip.textContent ?? ""] : [];
    }), t.invReviewRemoveLine);
}

/** Textos del diálogo recortados con «…» o que no caben en su caja (cifras y rótulos). */
async function clippedTexts(page: Page): Promise<string[]> {
  return page.evaluate((title) => {
    const d = document.querySelector<HTMLElement>(`[role="dialog"][aria-label="${title}"]`)!;
    return [...d.querySelectorAll<HTMLElement>('.truncate, [role="cell"], [role="columnheader"], [role="rowheader"], [data-numeric]')]
      .filter((el) => el.offsetParent !== null && el.scrollWidth > el.clientWidth + 1)
      .map((el) => el.textContent?.trim() ?? "");
  }, t.invReviewTitle);
}

/** La casilla y los botones del pie: dentro de la ventana y sin nada encima. */
async function actionsReachable(page: Page): Promise<string[]> {
  return page.evaluate((names) => {
    const footer = document.querySelector<HTMLElement>('[data-testid="invoice-review-footer"]')!;
    const targets = [
      ...names.map((name) => [...footer.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent?.trim() === name)),
      footer.querySelector<HTMLElement>('input[type="checkbox"]'),
    ];
    return targets.flatMap((el, i) => {
      if (!el) return [`falta ${names[i] ?? "casilla"}`];
      const r = el.getBoundingClientRect();
      if (r.top < 0 || r.bottom > window.innerHeight + 0.5 || r.left < 0 || r.right > window.innerWidth + 0.5) return [`${names[i] ?? "casilla"} fuera de la ventana`];
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return hit && (hit === el || el.contains(hit) || hit.contains(el)) ? [] : [`${names[i] ?? "casilla"} tapado por ${hit?.tagName}`];
    });
  }, [t.invReviewDiscard, t.cancel, t.invReviewConfirm, t.invRecHideDetail]);
}

async function shotStep(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ animations: "disabled", path: path.join(SHOTS, `${test.info().project.name}-recorrido-${name}.png`) });
}

/** El elemento con foco se ve y no lo tapa la cabecera ni el pie fijos. */
async function expectFocusVisible(page: Page) {
  await expect.poll(() => page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body) return "sin foco";
    const box = el.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + Math.min(12, box.width / 2), box.top + Math.min(8, box.height / 2));
    return hit && (hit === el || el.contains(hit)) ? "visible" : `tapado por ${hit?.tagName}`;
  }), { timeout: 5_000 }).toBe("visible");
}

test("captura con zoom del navegador al 125 % en 1366×768", async ({ browser }) => {
  test.skip(!SHOTS || MEASURE_ONLY || test.info().project.name !== "desktop", "Solo para capturas");
  // 1366×768 con zoom 125 %: 1093×614 px CSS dibujados a escala 1,25.
  const context = await browser.newContext({ ...test.info().project.use, viewport: { width: 1093, height: 614 }, deviceScaleFactor: 1.25 });
  const page = await context.newPage();
  const f = await setup(page);
  await f.openInvoice();
  mkdirSync(SHOTS!, { recursive: true });
  await page.screenshot({ animations: "disabled", path: path.join(SHOTS!, "zoom125-1366x768-1-inicio.png") });
  await dialog(page).getByTestId("new-ingredients-block").evaluate((el) => el.scrollIntoView({ block: "start" }));
  await page.screenshot({ animations: "disabled", path: path.join(SHOTS!, "zoom125-1366x768-2-insumos-nuevos.png") });
  await dialog(page).getByTestId("invoice-review-line").first().evaluate((el) => el.scrollIntoView({ block: "start" }));
  await page.screenshot({ animations: "disabled", path: path.join(SHOTS!, "zoom125-1366x768-3-lineas.png") });
  await dialog(page).getByTestId("invoice-review-footer").getByRole("button", { name: t.invRecShowDetail, exact: true }).click();
  await page.screenshot({ animations: "disabled", path: path.join(SHOTS!, "zoom125-1366x768-5-detalle-abierto.png") });
  expect(await actionsReachable(page)).toEqual([]);
  await context.close();
});
