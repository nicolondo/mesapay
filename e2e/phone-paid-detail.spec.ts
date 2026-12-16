/**
 * «Ver qué pagó»: icono en la tarjeta de la mesa que acaba de pagar desde el
 * celular (Mesas y terminal) y hoja con el detalle.
 *
 *   DATABASE_URL=…/mesapay_<algo>_validation PLAYWRIGHT_BASE_URL=http://localhost:<puerto> \
 *     npx playwright test e2e/phone-paid-detail.spec.ts
 *
 * Con PHONE_PAID_SHOTS=<carpeta> deja además las capturas de evidencia.
 */
import { test, expect, type Locator, type Page } from "@playwright/test";
import { PrismaClient, type PaymentMethod } from "@prisma/client";
import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import es from "../messages/es.json";

const databaseUrl = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
test.skip(
  !["localhost", "127.0.0.1"].includes(databaseUrl.hostname) ||
    !/^\/mesapay_.*validation$/.test(databaseUrl.pathname) ||
    !/^http:\/\/localhost:/.test(process.env.PLAYWRIGHT_BASE_URL ?? ""),
  "Isolated local app and validation database required",
);
test.setTimeout(120_000);
const db = new PrismaClient();
test.afterAll(() => db.$disconnect());
const t = es.opTables;
const SHOTS = process.env.PHONE_PAID_SHOTS;
const LONG_LABEL = "Terraza junto a la fuente, mesa larga de cumpleaños";

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  await page.addStyleTag({ content: "nextjs-portal{display:none!important}" });
  const vp = page.viewportSize()!;
  await page.screenshot({ path: join(SHOTS, `${name}-${vp.width}x${vp.height}.png`) });
}

async function setup(page: Page, role: "operator" | "terminal") {
  const token = randomUUID();
  const password = `Phone-paid-${token}`;
  const headers = { "x-real-ip": `127.6.${parseInt(token.slice(0, 2), 16)}.${parseInt(token.slice(2, 4), 16)}` };
  await page.setExtraHTTPHeaders(headers);
  await page.route(/^https?:\/\//, (route) =>
    ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort(),
  );
  const restaurant = await db.restaurant.create({ data: { name: "Pagos del celular", slug: `phone-paid-${token}`, country: "CO" } });
  const user = await db.user.create({
    data: { email: `phone-paid-${token}@example.test`, passwordHash: await bcrypt.hash(password, 4), role, restaurantId: restaurant.id, name: "Caja" },
  });
  const waiter = await db.user.create({
    data: { email: `waiter-${token}@example.test`, passwordHash: "x", role: "mesero", restaurantId: restaurant.id, name: "Carlos Mesero" },
  });
  const now = Date.now();
  const ago = (min: number) => new Date(now - min * 60_000);

  // Mesa 7, etiqueta larga: pago único desde el celular hace 1 min.
  const single = await db.table.create({ data: { restaurantId: restaurant.id, number: 7, label: LONG_LABEL, qrToken: randomUUID() } });
  const singleOrder = await db.order.create({
    data: {
      restaurantId: restaurant.id, tableId: single.id, shortCode: randomUUID(), status: "paid", paidAt: ago(1),
      subtotalCents: 9_000_000, tipCents: 900_000, totalCents: 9_900_000,
      items: { create: [
        { nameSnapshot: "Bandeja paisa", qty: 2, priceCentsSnapshot: 3_000_000 },
        { nameSnapshot: "Limonada de coco", qty: 3, priceCentsSnapshot: 1_000_000 },
      ] },
    },
  });
  await addPayment(restaurant.id, singleOrder.id, "kushki_card", 9_900_000, ago(1), { holder: "ANA RUIZ", tip: 900_000 });

  // Mesa 12: dividida, el mesero cobró una parte y el comensal cerró desde el celular.
  const split = await db.table.create({ data: { restaurantId: restaurant.id, number: 12, qrToken: randomUUID() } });
  const splitOrder = await db.order.create({
    data: {
      restaurantId: restaurant.id, tableId: split.id, shortCode: randomUUID(), status: "paid", paidAt: ago(1),
      subtotalCents: 8_000_000, totalCents: 8_000_000,
      items: { create: [
        { nameSnapshot: "Ajiaco", qty: 1, priceCentsSnapshot: 5_000_000, guestName: "Luis" },
        { nameSnapshot: "Arepa", qty: 1, priceCentsSnapshot: 3_000_000, guestName: "Ana" },
      ] },
    },
  });
  await addPayment(restaurant.id, splitOrder.id, "cash", 5_000_000, ago(4), { collectedBy: waiter.id, split: 2 });
  await addPayment(restaurant.id, splitOrder.id, "kushki_card", 3_000_000, ago(1), { holder: "Ana", split: 2 });

  // Mesa 3 ocupada, para que «Activas» tenga algo más que las pagadas.
  const open = await db.table.create({ data: { restaurantId: restaurant.id, number: 3, qrToken: randomUUID() } });
  await db.order.create({
    data: {
      restaurantId: restaurant.id, tableId: open.id, shortCode: randomUUID(), status: "placed",
      subtotalCents: 2_000_000, totalCents: 2_000_000,
      items: { create: [{ nameSnapshot: "Sopa", qty: 1, priceCentsSnapshot: 2_000_000 }] },
    },
  });

  const csrf = await (await page.request.get("/api/auth/csrf")).json();
  await page.request.post("/api/auth/callback/credentials", {
    headers: { ...headers, "X-Auth-Return-Redirect": "1" },
    form: { csrfToken: csrf.csrfToken, email: user.email, password, callbackUrl: `${process.env.PLAYWRIGHT_BASE_URL}/` },
  });
  expect((await (await page.request.get("/api/auth/session")).json()).user.id).toBe(user.id);
  // Reloj controlable desde el instante real: el servidor y la página
  // arrancan de acuerdo y luego se adelanta sólo el de la página.
  await page.clock.install({ time: now });
  return {
    single, split,
    cleanup: async () => {
      await db.restaurant.delete({ where: { id: restaurant.id } });
      await db.user.deleteMany({ where: { id: { in: [user.id, waiter.id] } } });
    },
  };
}

async function addPayment(
  restaurantId: string, orderId: string, method: PaymentMethod, amountCents: number, at: Date,
  opts: { holder?: string; collectedBy?: string; split?: number; tip?: number },
) {
  const payment = await db.payment.create({
    data: {
      orderId, method, amountCents, tipCents: opts.tip ?? 0, status: "approved", settledAt: at, createdAt: at,
      collectedByUserId: opts.collectedBy, splitOfCount: opts.split,
    },
  });
  if (opts.holder) {
    await db.kushkiTransaction.create({
      data: { restaurantId, paymentId: payment.id, kushkiTxId: randomUUID(), kind: "charge", status: "approved", amountCents, raw: {}, cardHolderName: opts.holder },
    });
  }
}

/** Textos de la tarjeta que el botón tapa (debe ser ninguno). */
function textUnderButton(button: Locator) {
  return button.evaluate((btn) => {
    const card = btn.parentElement!;
    const b = btn.getBoundingClientRect();
    const hits: string[] = [];
    const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (!node.textContent?.trim() || btn.contains(node)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const r of range.getClientRects()) {
        if (r.width && r.height && r.right > b.left && r.left < b.right && r.bottom > b.top && r.top < b.bottom) {
          hits.push(node.textContent.trim());
        }
      }
    }
    // Dentro de la tarjeta que se ve (el enlace o botón hermano), no sólo
    // del envoltorio: la fila de la grilla puede estirarlo.
    const tile = (card.firstElementChild as HTMLElement).getBoundingClientRect();
    const inside = b.top >= tile.top - 0.5 && b.bottom <= tile.bottom + 0.5 && b.left >= tile.left - 0.5 && b.right <= tile.right + 0.5;
    return { hits, width: b.width, height: b.height, inside };
  });
}

async function expectIconClear(button: Locator) {
  await expect(button).toBeVisible();
  const r = await textUnderButton(button);
  expect(r.hits).toEqual([]);
  expect(r.width).toBeGreaterThanOrEqual(44);
  expect(r.height).toBeGreaterThanOrEqual(44);
  expect(r.inside).toBe(true);
}

/** Contraste del título de la hoja contra su fondo (WCAG). */
function sheetContrast(sheet: Locator) {
  return sheet.evaluate((panel) => {
    const lum = (css: string) => {
      const [r, g, b] = css.match(/\d+(\.\d+)?/g)!.slice(0, 3).map(Number).map((v) => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const fg = lum(getComputedStyle(panel.querySelector("h2")!).color);
    const bg = lum(getComputedStyle(panel).backgroundColor);
    return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
  });
}

/** El icono de la tarjeta de la mesa `number` (la primera aparición visible). */
const icon = (page: Page, number: number) =>
  page
    .locator("div.relative:not(:has(div.relative))")
    .filter({ has: page.locator(`text=/^(M-${number}|Mesa ${number})$/`) })
    .getByRole("button", { name: t.viewPhonePaidDetail, exact: true })
    .first();
const anyIcon = (page: Page) => page.getByRole("button", { name: t.viewPhonePaidDetail, exact: true });
const sheet = (page: Page) => page.getByRole("dialog", { name: t.phonePaidDetailTitle });

/**
 * Adelanta el reloj de la página y deja correr 11 s más: si el intervalo de
 * 10 s de la grilla se registró después del salto (hidratación), igual
 * vuelve a leer la hora ya adelantada.
 */
async function jump(page: Page, mmss: string) {
  await page.clock.fastForward(mmss);
  await page.clock.runFor(11_000);
}

const viewport = (page: Page, project: string) =>
  page.setViewportSize(project === "mobile" ? { width: 390, height: 844 } : { width: 1280, height: 800 });
const dark = (page: Page, on: boolean) =>
  page.evaluate((v) => (v ? document.documentElement.setAttribute("data-op-theme", "dark") : document.documentElement.removeAttribute("data-op-theme")), on);

test("B2/M5 Mesas: el icono tiene su sitio en la tarjeta y 44 px", async ({ page }, info) => {
  await viewport(page, info.project.name);
  const f = await setup(page, "operator");
  try {
    await page.goto("/operator/tables");
    await expect(page.getByText(t.tilePaidFromPhone).first()).toBeVisible();
    await expect(page.getByText(LONG_LABEL).first()).toBeVisible();
    await expectIconClear(icon(page, 7));
    await expectIconClear(icon(page, 12));
    await shot(page, "mesas-icono");
    await dark(page, true);
    await shot(page, "mesas-icono-oscuro");
  } finally {
    await f.cleanup();
  }
});

test("B2/M5 terminal: el icono no pisa «Pagó desde el celular» ni el total", async ({ page }, info) => {
  await viewport(page, info.project.name);
  const f = await setup(page, "terminal");
  try {
    await page.goto("/terminal");
    await expect(page.getByText(es.opTerminal.tilePaidFromPhone.split("{")[0].trim()).first()).toBeVisible();
    await expectIconClear(icon(page, 7));
    await expectIconClear(icon(page, 12));
    await shot(page, "terminal-icono");
  } finally {
    await f.cleanup();
  }
});

test("B1 terminal: la hoja abierta desde la terminal se lee", async ({ page }, info) => {
  await viewport(page, info.project.name);
  const f = await setup(page, "terminal");
  try {
    await page.goto("/terminal");
    await page.getByRole("button", { name: t.viewPhonePaidDetail, exact: true }).first().click();
    await expect(sheet(page).getByText("Ajiaco").or(sheet(page).getByText("Bandeja paisa"))).toBeVisible();
    // Antes heredaba el texto claro de la terminal sobre fondo blanco (~1,1:1).
    expect(await sheetContrast(sheet(page))).toBeGreaterThan(4.5);
    await shot(page, "terminal-hoja");
  } finally {
    await f.cleanup();
  }
});

test("I1 terminal: el icono se va cuando la mesa deja de estar «recién pagada»", async ({ page }, info) => {
  await viewport(page, info.project.name);
  const f = await setup(page, "terminal");
  try {
    await page.goto("/terminal");
    await expect(anyIcon(page)).toHaveCount(2);
    // Vencido el resalte (3 min) sigue «recién pagada»: el icono sigue.
    await jump(page, "04:00");
    await expect(anyIcon(page)).toHaveCount(2);
    // Pasados los 15 min ya no (antes se quedaba para siempre).
    await jump(page, "12:00");
    await expect(anyIcon(page)).toHaveCount(0);
  } finally {
    await f.cleanup();
  }
});

test("I1 Mesas: misma regla que la terminal", async ({ page }, info) => {
  await viewport(page, info.project.name);
  const f = await setup(page, "operator");
  try {
    await page.goto("/operator/tables");
    await expect(icon(page, 7)).toBeVisible();
    await jump(page, "04:00");
    await expect(icon(page, 7)).toBeVisible();
    await jump(page, "12:00");
    await expect(anyIcon(page)).toHaveCount(0);
  } finally {
    await f.cleanup();
  }
});

test("I2 Mesas: la hoja sigue abierta cuando vence el resalte y la mesa sale de «Activas»", async ({ page }, info) => {
  await viewport(page, info.project.name);
  const f = await setup(page, "operator");
  try {
    await page.goto("/operator/tables");
    await icon(page, 12).click();
    await expect(sheet(page).getByText("Ajiaco")).toBeVisible();
    await jump(page, "03:30");
    await expect(page.getByText(t.tilePaidFromPhone)).toHaveCount(0);
    await expect(sheet(page)).toBeVisible();
    await expect(sheet(page).getByText("Ajiaco")).toBeVisible();
  } finally {
    await f.cleanup();
  }
});

test("I2 terminal: la hoja sigue abierta cuando vence el resalte", async ({ page }, info) => {
  await viewport(page, info.project.name);
  const f = await setup(page, "terminal");
  try {
    await page.goto("/terminal");
    await icon(page, 12).click();
    await expect(sheet(page).getByText("Ajiaco")).toBeVisible();
    await jump(page, "03:30");
    await expect(sheet(page)).toBeVisible();
  } finally {
    await f.cleanup();
  }
});

test("I3: «Cobró» el mesero y «Pagó» el comensal; legible en claro y en oscuro", async ({ page }, info) => {
  await viewport(page, info.project.name);
  const f = await setup(page, "operator");
  try {
    await page.goto("/operator/tables");
    await icon(page, 7).click();
    await expect(sheet(page).getByText(t.phonePaidDetailPaidBy.replace("{name}", "ANA RUIZ"))).toBeVisible();
    await shot(page, "hoja-pago-unico");
    await page.keyboard.press("Escape");
    await expect(sheet(page)).toBeHidden();

    await icon(page, 12).click();
    await expect(sheet(page).getByText(t.phonePaidDetailCollectedBy.replace("{name}", "Carlos Mesero"))).toBeVisible();
    await expect(sheet(page).getByText(t.phonePaidDetailPaidBy.replace("{name}", "Ana"))).toBeVisible();
    await expect(sheet(page).getByText(t.phonePaidDetailPaidBy.replace("{name}", "Carlos Mesero"))).toHaveCount(0);
    expect(await sheetContrast(sheet(page))).toBeGreaterThan(4.5);
    await shot(page, "hoja-dividida");
    await dark(page, true);
    expect(await sheetContrast(sheet(page))).toBeGreaterThan(4.5);
    await shot(page, "hoja-dividida-oscuro");
  } finally {
    await f.cleanup();
  }
});

test("M5: ante un error de red la hoja ofrece «Reintentar»", async ({ page }, info) => {
  await viewport(page, info.project.name);
  const f = await setup(page, "operator");
  try {
    await page.goto("/operator/tables");
    let fail = true;
    await page.route("**/recent-payment?*", (route) => (fail ? route.abort("failed") : route.continue()));
    await icon(page, 7).click();
    const retry = sheet(page).getByRole("button", { name: t.phonePaidDetailRetry, exact: true });
    await expect(retry).toBeVisible();
    await expect(sheet(page).getByText(t.phonePaidDetailError)).toBeVisible();
    await shot(page, "hoja-error-reintentar");
    fail = false;
    await retry.click();
    await expect(sheet(page).getByText("Bandeja paisa")).toBeVisible();
  } finally {
    await f.cleanup();
  }
});
