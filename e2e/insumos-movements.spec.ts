import { test, expect, type Locator, type Page } from "@playwright/test";
import { PrismaClient, type StockMovementKind, type WasteReason } from "@prisma/client";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import es from "../messages/es.json";

// Pedido del dueño: ver los movimientos de un insumo con un clic desde la
// página de Insumos. Panel encima de la lista: kardex con saldo, documento de
// origen, filtro por tipo, «Cargar más», estados y cierre con ✕ / Escape.
const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
test.skip(
  !["127.0.0.1", "localhost"].includes(database.hostname)
    || !/^\/mesapay_.*validation$/.test(database.pathname)
    || !/^http:\/\/localhost:/.test(process.env.PLAYWRIGHT_BASE_URL ?? ""),
  "An isolated local app and validation database are required",
);
const db = new PrismaClient();
test.afterAll(() => db.$disconnect());
const t = es.opErp;

const HISTORY_NAME = "Harina de trigo";
const EMPTY_NAME = "Azúcar morena";
const UNTRACKED_NAME = "Servilletas";

/** Gramos → como los muestra la app (punto decimal, kg desde 1000 g). */
const grams = (value: number) => {
  const abs = Math.abs(value);
  const text = abs >= 1000 ? `${Number((abs / 1000).toFixed(2))} kg` : `${abs} g`;
  return (value < 0 ? "−" : "") + text;
};

type Seeded = { kind: StockMovementKind; qty: number; value: number; reason?: WasteReason; doc?: "po" | "order" | "count" };

async function setup(page: Page, modules = ["inventory", "purchasing", "recipes"]) {
  page.on("dialog", (dialog) => dialog.accept());
  await page.route(/^https?:\/\//, (route) => ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  const token = randomUUID();
  const password = `Kardex-${token}`;
  const restaurant = await db.restaurant.create({ data: { name: "Kardex QA", slug: `kardex-${token}`, enabledModules: modules } });
  const user = await db.user.create({ data: { email: `kardex-${token}@example.test`, passwordHash: await bcrypt.hash(password, 4), role: "operator", restaurantId: restaurant.id } });
  const supplier = await db.supplier.create({ data: { restaurantId: restaurant.id, name: "Molinos QA" } });
  const purchase = await db.purchaseOrder.create({ data: { restaurantId: restaurant.id, supplierId: supplier.id, number: 7, status: "received" } });
  const table = await db.table.create({ data: { restaurantId: restaurant.id, number: 1, qrToken: token } });
  const order = await db.order.create({ data: { restaurantId: restaurant.id, tableId: table.id, status: "paid", shortCode: `K${token.slice(0, 6).toUpperCase()}` } });
  const count = await db.stockCount.create({ data: { restaurantId: restaurant.id, status: "closed", closedAt: new Date() } });

  // Del más viejo al más nuevo: compra, 34 consumos por venta, merma, ajustes y conteo.
  const history: Seeded[] = [
    { kind: "purchase_in", qty: 25_000, value: 75_000, doc: "po" },
    ...Array.from({ length: 34 }, (_, index): Seeded => ({ kind: "sale_consumption", qty: -200, value: -600, ...(index === 33 ? { doc: "order" as const } : {}) })),
    { kind: "waste", qty: -500, value: -1500, reason: "expired" },
    { kind: "adjust_in", qty: 2000, value: 6000 },
    { kind: "adjust_out", qty: -300, value: -900 },
    { kind: "count_adjust", qty: -400, value: -1200, doc: "count" },
  ];
  const qty = history.reduce((sum, row) => sum + row.qty, 0);
  const value = history.reduce((sum, row) => sum + row.value, 0);
  const flour = await db.ingredient.create({ data: {
    restaurantId: restaurant.id, name: HISTORY_NAME, measureKind: "mass",
    stockLevel: { create: { restaurantId: restaurant.id, qtyBase: qty, totalValueCents: value } },
  } });
  const start = Date.now() - history.length * 3_600_000;
  for (const [index, row] of history.entries()) {
    await db.stockMovement.create({ data: {
      restaurantId: restaurant.id, ingredientId: flour.id, kind: row.kind, qtyBase: row.qty, valueCents: row.value,
      wasteReason: row.reason ?? null, createdAt: new Date(start + index * 3_600_000), createdById: user.id,
      purchaseOrderId: row.doc === "po" ? purchase.id : null, orderId: row.doc === "order" ? order.id : null,
      stockCountId: row.doc === "count" ? count.id : null,
    } });
  }
  await db.ingredient.create({ data: { restaurantId: restaurant.id, name: EMPTY_NAME, measureKind: "mass" } });
  const untracked = await db.ingredient.create({ data: { restaurantId: restaurant.id, name: UNTRACKED_NAME, measureKind: "count", trackInventory: false } });

  await Promise.all([page.waitForResponse((response) => response.url().endsWith("/api/auth/session") && response.ok()), page.goto("/signin")]);
  await page.getByLabel("Correo", { exact: true }).fill(user.email);
  await page.getByLabel("Contraseña", { exact: true }).fill(password);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((url) => url.pathname === "/operator");
  await page.goto("/operator/settings/insumos");
  await expect(page.getByText(HISTORY_NAME, { exact: true }).first()).toBeVisible();

  // Saldo esperado después de cada movimiento, del más reciente al más antiguo.
  let running = qty;
  const expected = [...history].reverse().map((row) => {
    const after = running;
    running -= row.qty;
    return { ...row, after };
  });
  return {
    expected, flourId: flour.id, untrackedId: untracked.id, purchaseId: purchase.id, orderId: order.id, qty, value,
    cleanup: async () => {
      await db.restaurant.delete({ where: { id: restaurant.id } });
      await db.user.deleteMany({ where: { id: user.id } });
    },
  };
}

const actionFor = (page: Page, name: string) => page.getByRole("button", { name: `Ver los movimientos de ${name}`, exact: true });
const panelFor = (page: Page, name: string) => page.getByRole("dialog", { name: `Movimientos de ${name}`, exact: true });
const rowsOf = (panel: Locator) => panel.locator("[data-movement-row]");
const shot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(`${name}.png`) });

/** La ✕ sigue a la vista y pulsable después de desplazar el panel hasta el final. */
async function expectCloseFixed(panel: Locator, close: Locator) {
  const scrolled = await panel.evaluate((root) => {
    const areas = [root, ...root.querySelectorAll("*")].filter((el) => /(auto|scroll)/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 2);
    for (const el of areas) el.scrollTop = el.scrollHeight;
    return areas.reduce((max, el) => Math.max(max, el.scrollTop), 0);
  });
  expect(scrolled).toBeGreaterThan(40);
  await expect.poll(() => close.evaluate((button) => {
    const r = button.getBoundingClientRect();
    if (r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth) return "fuera del viewport";
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return hit && button.contains(hit) ? "ok" : `tapada por ${hit?.tagName ?? "nada"}`;
  })).toBe("ok");
}

/** El menú «⋯» abierto queda entero dentro de la pantalla y cada opción se puede tocar. */
async function expectMenuInView(page: Page) {
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  const problems = await menu.evaluate((element) => {
    const r = element.getBoundingClientRect();
    const out: string[] = [];
    if (r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth) out.push("fuera de la pantalla");
    for (const item of element.querySelectorAll("[role=menuitem]")) {
      const b = item.getBoundingClientRect();
      const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      if (!hit || !item.contains(hit)) out.push(`tapado: ${item.textContent}`);
    }
    return out;
  });
  expect(problems).toEqual([]);
}

/** Nada del panel se sale por los lados ni se corta en dos líneas dentro de una cifra. */
async function expectNoOverflow(panel: Locator) {
  const problems = await panel.evaluate((root) => {
    const box = root.getBoundingClientRect();
    const out: string[] = [];
    for (const el of root.querySelectorAll<HTMLElement>("[data-movement-qty], [data-movement-balance], [data-ledger-stock], time, .tabular-nums")) {
      const r = el.getBoundingClientRect();
      if (r.width === 0) continue;
      if (r.right > box.right + 1 || r.left < box.left - 1) out.push(`desborda: ${el.textContent}`);
      const lineHeight = parseFloat(getComputedStyle(el).lineHeight) || 16;
      if (el.getClientRects().length > 1 || r.height > lineHeight * 1.6) out.push(`partido: ${el.textContent}`);
    }
    if (root.scrollWidth > root.clientWidth + 1) out.push("scroll horizontal");
    return out;
  });
  expect(problems).toEqual([]);
}

test("a click on «Movimientos» shows the item's kardex with balances, documents, type filter and load more", async ({ page }, info) => {
  test.setTimeout(180_000);
  if (info.project.name === "desktop") await page.setViewportSize({ width: 1280, height: 800 });
  const seed = await setup(page);
  try {
    // La acción está en la fila, con nombre claro, junto a Editar.
    const action = actionFor(page, HISTORY_NAME);
    await expect(action).toBeVisible();
    await expect(action).toHaveText(t.insMovAction);
    if (info.project.name !== "desktop") {
      const cards = page.locator("li").filter({ has: page.getByRole("button", { name: /^Ver los movimientos de / }) });
      // En el celular la línea de datos (categoría, unidad…) no la tapa ninguna acción…
      const dataWidths = await cards.evaluateAll((items) => items.map((card) => (card.querySelector("div.truncate") as HTMLElement).getBoundingClientRect().width));
      for (const width of dataWidths) expect(width).toBeGreaterThan(200);
      // …y costo, Movimientos, Editar y «⋯» van en UNA línea, sin nada cortado.
      const layout = await cards.evaluateAll((items) => items.map((card) => {
        const box = card.getBoundingClientRect();
        const actions = [...card.querySelectorAll("button[aria-label^='Ver los movimientos'], button[aria-label^='Editar '], button[aria-haspopup='menu']")];
        const centers = actions.map((b) => { const r = b.getBoundingClientRect(); return r.top + r.height / 2; });
        return {
          spread: Math.round(Math.max(...centers) - Math.min(...centers)),
          clipped: [...card.querySelectorAll("button")].filter((b) => b.getBoundingClientRect().right > box.right + 1).length,
        };
      }));
      for (const card of layout) expect(card.clipped).toBe(0);
      for (const card of layout) expect(card.spread).toBeLessThanOrEqual(2);
      // A 390 px ni la página ni la lista se desplazan de lado.
      await expectNoHorizontalScroll(page);
      // Archivar y Eliminar están en «⋯» (Eliminar solo donde hoy aparece, en rojo).
      await page.getByRole("button", { name: `Acciones de ${EMPTY_NAME}`, exact: true }).click();
      const menu = page.getByRole("menu");
      await expect(menu.getByRole("menuitem")).toHaveText([t.mergeAction, t.archiveIngredient, t.deleteIngredient]);
      await expect(menu.getByRole("menuitem", { name: t.deleteIngredient, exact: true })).toHaveClass(/mp-rowmenu__item--danger/);
      await expectMenuInView(page);
      await shot(page, "07-celular-menu-abierto");
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
      await expect(page.getByRole("button", { name: `Acciones de ${EMPTY_NAME}`, exact: true })).toBeFocused();
      await page.getByRole("button", { name: `Acciones de ${HISTORY_NAME}`, exact: true }).click();
      await expect(menu.getByRole("menuitem")).toHaveText([t.mergeAction, t.archiveIngredient]);
      await page.keyboard.press("Escape");
    }
    await shot(page, "01-lista-con-accion");
    await action.click();
    const panel = panelFor(page, HISTORY_NAME);
    await expect(panel).toBeVisible();
    await expect(panel.locator("[data-ledger-stock]")).toHaveText(grams(seed.qty));
    await expect(rowsOf(panel)).toHaveCount(30);
    await expect(panel.getByText("Mostrando los 30 más recientes; hay más").first()).toBeVisible();

    // Fila por fila: tipo, cantidad con signo y unidad, saldo después.
    const checkRows = async (count: number, rows = seed.expected) => {
      for (let index = 0; index < count; index++) {
        const row = rowsOf(panel).nth(index);
        const want = rows[index];
        await expect(row.locator("[data-movement-qty]")).toHaveText((want.qty >= 0 ? "+" : "") + grams(want.qty));
        await expect(row.locator("[data-movement-balance] b")).toHaveText(grams(want.after));
      }
    };
    await checkRows(30);
    const first = rowsOf(panel).nth(0);
    await expect(first).toContainText(t.kindCountAdjust);
    await expect(first.getByRole("link", { name: /^Conteo del / })).toHaveAttribute("href", "/operator/inventario?tab=conteos");
    await expect(rowsOf(panel).nth(3)).toContainText(`${t.kindWaste} · ${t.wasteExpired}`);
    await expect(rowsOf(panel).nth(4).getByRole("link", { name: /^Cuenta K/ })).toHaveAttribute("href", `/operator/orders/${seed.orderId}`);
    await expectNoOverflow(panel);
    await shot(page, "02-panel-historial");

    // Si «Cargar más» falla, lo cargado se queda y se puede reintentar ahí mismo.
    let failNext = true;
    await page.route(/\/api\/operator\/stock\/movements\?.*cursor=/, (route) => {
      if (!failNext) return route.continue();
      failNext = false;
      return route.abort("failed");
    });
    await panel.getByRole("button", { name: t.loadMore, exact: true }).click();
    await expect(panel.getByRole("alert").filter({ hasText: t.errLoadFailed })).toBeVisible();
    await expect(rowsOf(panel)).toHaveCount(30);
    // «Cargar más» (al reintentar): el resto, hasta la compra con su orden de compra.
    await panel.getByRole("button", { name: t.retry, exact: true }).click();
    await expect(rowsOf(panel)).toHaveCount(39);
    await expect(panel.getByText("39 movimientos en total")).toBeVisible();
    await checkRows(39);
    const last = rowsOf(panel).nth(38);
    await expect(last).toContainText(t.kindPurchaseIn);
    await expect(last.getByRole("link", { name: "Orden de compra 7", exact: true })).toHaveAttribute("href", `/operator/compras?oc=${seed.purchaseId}`);
    await expect(last.locator("[data-movement-balance] b")).toHaveText("25 kg");

    // La ✕ queda fija al desplazar.
    const close = panel.getByRole("button", { name: t.closeSheet, exact: true });
    await expectCloseFixed(panel, close);

    // Filtro por tipo: solo mermas, con su saldo real (cuenta todo lo posterior).
    await panel.getByRole("combobox", { name: t.insMovFilterLabel, exact: true }).selectOption("waste");
    await expect(rowsOf(panel)).toHaveCount(1);
    await expect(rowsOf(panel).first()).toContainText(`${t.kindWaste} · ${t.wasteExpired}`);
    await expect(rowsOf(panel).first().locator("[data-movement-balance] b")).toHaveText(grams(seed.expected[3].after));
    await shot(page, "03-panel-filtro-merma");
    // Filtro con más de una página: consumo por venta.
    await panel.getByRole("combobox", { name: t.insMovFilterLabel, exact: true }).selectOption("sale_consumption");
    await expect(rowsOf(panel)).toHaveCount(30);
    await panel.getByRole("button", { name: t.loadMore, exact: true }).click();
    await expect(rowsOf(panel)).toHaveCount(34);
    await checkRows(34, seed.expected.filter((row) => row.kind === "sale_consumption"));

    // Escape cierra y el foco vuelve al botón.
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(action).toBeFocused();
    // ✕ también, y el foco vuelve igual.
    await action.click();
    await expect(panelFor(page, HISTORY_NAME)).toBeVisible();
    await panelFor(page, HISTORY_NAME).getByRole("button", { name: t.closeSheet, exact: true }).click();
    await expect(panelFor(page, HISTORY_NAME)).toHaveCount(0);
    await expect(action).toBeFocused();

    // Estado vacío.
    await actionFor(page, EMPTY_NAME).click();
    const empty = panelFor(page, EMPTY_NAME);
    await expect(empty.getByText(t.insMovEmpty, { exact: true })).toBeVisible();
    await shot(page, "04-panel-vacio");
    await page.keyboard.press("Escape");
    await expect(empty).toHaveCount(0);

    // No inventariable: explicación, nunca un error.
    await actionFor(page, UNTRACKED_NAME).click();
    const untracked = panelFor(page, UNTRACKED_NAME);
    await expect(untracked.getByText(t.insMovUntracked, { exact: true })).toBeVisible();
    await expect(untracked.getByRole("alert")).toHaveCount(0);
    await page.keyboard.press("Escape");

    // Desde la ficha del insumo: se abre encima y al cerrarlo se sigue editando.
    await page.getByRole("button", { name: `Editar ${HISTORY_NAME}`, exact: true }).click();
    const editor = page.getByRole("dialog", { name: t.editIngredient, exact: true });
    await expect(editor).toBeVisible();
    const editorLink = editor.getByRole("button", { name: t.insMovEditorLink, exact: true });
    await editorLink.click();
    await expect(panelFor(page, HISTORY_NAME)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(panelFor(page, HISTORY_NAME)).toHaveCount(0);
    await expect(editor).toBeVisible();
    await expect(editorLink).toBeFocused();
    await editor.getByRole("button", { name: t.cancel, exact: true }).first().click();
    await expect(editor).toHaveCount(0);

    // «Ver en Inventario»: la pestaña Movimientos, ya filtrada por el insumo.
    await action.click();
    await panelFor(page, HISTORY_NAME).getByRole("link", { name: t.insMovSeeInInventory, exact: true }).click();
    await page.waitForURL((url) => url.pathname === "/operator/inventario");
    expect(new URL(page.url()).searchParams.get("insumo")).toBe(seed.flourId);
    await expect(page.getByRole("tab", { name: /Movimientos/ })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("combobox", { name: t.movFilterIngredient, exact: true })).toHaveValue(seed.flourId);
    await expect(page.getByText("Mostrando los 30 más recientes; hay más").first()).toBeVisible();

    // Un insumo que no está en la lista del selector (no inventariable, sin
    // movimientos) se ve con su nombre, no con su identificador.
    await page.goto(`/operator/inventario?tab=movimientos&insumo=${seed.untrackedId}`);
    const select = page.getByRole("combobox", { name: t.movFilterIngredient, exact: true });
    await expect(select).toHaveValue(seed.untrackedId);
    await expect(select.locator("option:checked")).toHaveText(UNTRACKED_NAME);
    await expect(page.getByText(t.movementsEmptyFiltered, { exact: true })).toBeVisible();
  } finally {
    await seed.cleanup();
  }
});

/**
 * Cada fila de la tabla (desde 1024 px) mide UNA línea: las acciones no bajan
 * de línea, la fila mide lo mismo que con solo «Editar» (el botón que ya tenía
 * en origin/main: 33 px) y nada se corta.
 */
async function expectOneLineRows(page: Page) {
  const rows = await page.getByRole("table").locator("tbody tr").evaluateAll((trs) => trs.filter((tr) => tr.querySelector("button[aria-haspopup='menu']")).map((tr) => {
    const cell = tr.lastElementChild as HTMLElement;
    const wrapper = tr.closest("table")!.parentElement!;
    const box = wrapper.getBoundingClientRect();
    const buttons = [...cell.querySelectorAll("button")];
    const centers = buttons.map((b) => { const r = b.getBoundingClientRect(); return r.top + r.height / 2; });
    const height = tr.getBoundingClientRect().height;
    // La misma fila con solo «Editar» en «Acciones»: si mide igual, lo nuevo no la agranda.
    const kids = ([...cell.children] as HTMLElement[]).filter((kid) => !kid.getAttribute("aria-label")?.startsWith("Editar "));
    for (const kid of kids) kid.style.display = "none";
    const withoutActions = tr.getBoundingClientRect().height;
    for (const kid of kids) kid.style.display = "";
    return {
      height: Math.round(height), extra: Math.round(height - withoutActions),
      spread: Math.round(Math.max(...centers) - Math.min(...centers)),
      clipped: buttons.filter((b) => b.getBoundingClientRect().right > box.right + 1).map((b) => b.getAttribute("aria-label")),
    };
  }));
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    expect(row.extra, JSON.stringify(row)).toBeLessThanOrEqual(1);
    expect(row.spread, JSON.stringify(row)).toBeLessThanOrEqual(2);
    expect(row.height, JSON.stringify(row)).toBeLessThanOrEqual(40);
    expect(row.clipped).toEqual([]);
  }
  return rows.map((row) => row.height);
}

/** Ni la página ni la lista se desplazan de lado, y ningún botón de la lista queda fuera de ella. */
async function expectNoHorizontalScroll(page: Page) {
  const state = await page.evaluate(() => {
    const doc = document.documentElement;
    const list = (document.querySelector("table")?.parentElement ?? document.querySelector("ul.grid")?.parentElement) as HTMLElement;
    const box = list.getBoundingClientRect();
    const scrollers = [doc, list, ...document.querySelectorAll<HTMLElement>("#operator-content, main")];
    return {
      page: scrollers.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => `${el.tagName}#${el.id}: ${el.scrollWidth}>${el.clientWidth}`),
      clipped: [...list.querySelectorAll("button, input[type=checkbox]")]
        .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.right > box.right + 1 || r.left < box.left - 1); })
        .map((el) => el.getAttribute("aria-label")),
    };
  });
  expect(state).toEqual({ page: [], clipped: [] });
}

test("tablets get cards and desktops a one-line table, never scrolling sideways", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "Anchos de tableta y escritorio (el celular lo cubre el otro test)");
  test.setTimeout(180_000);
  const seed = await setup(page);
  try {
    const heights: Record<number, number[]> = {};
    for (const width of [768, 820, 1023, 1024, 1280, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      if (width < 1024) {
        // Tarjetas: sin tabla, con todo lo de cada insumo.
        await expect(page.getByRole("table")).toHaveCount(0);
        await expect(actionFor(page, HISTORY_NAME)).toBeVisible();
        for (const name of [EMPTY_NAME, HISTORY_NAME, UNTRACKED_NAME]) {
          await expect(page.getByRole("checkbox", { name: `Seleccionar ${name}`, exact: true })).toBeVisible();
          await expect(page.getByRole("button", { name: `Editar ${name}`, exact: true })).toBeVisible();
          await expect(page.getByRole("button", { name: `Acciones de ${name}`, exact: true })).toBeVisible();
        }
      } else {
        await expect(page.getByRole("table")).toBeVisible();
        heights[width] = await expectOneLineRows(page);
      }
      await expectNoHorizontalScroll(page);
      if ([768, 820, 1023, 1024, 1280].includes(width)) await shot(page, `05-lista-${width}`);
    }
    test.info().annotations.push({ type: "altura de fila (px)", description: JSON.stringify(heights) });

    // En tableta: menú «⋯» entero, Escape y foco de vuelta; seleccionar todos y la barra masiva.
    for (const width of [820, 1023]) {
      await page.setViewportSize({ width, height: 800 });
      const trigger = page.getByRole("button", { name: `Acciones de ${UNTRACKED_NAME}`, exact: true });
      await trigger.click();
      const menu = page.getByRole("menu");
      await expect(menu.getByRole("menuitem")).toHaveText([t.mergeAction, t.archiveIngredient, t.deleteIngredient]);
      await expectMenuInView(page);
      await shot(page, `06-lista-${width}-menu-abierto`);
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
      await expect(trigger).toBeFocused();
      const selectAll = page.getByRole("checkbox", { name: t.bulkSelectAll, exact: true });
      await selectAll.check();
      await expect(page.getByRole("button", { name: t.bulkChangeCategory, exact: true })).toBeVisible();
      await expectNoHorizontalScroll(page);
      if (width === 820) await shot(page, "07-tableta-seleccion");
      await selectAll.uncheck();
      await expect(page.getByRole("button", { name: t.bulkChangeCategory, exact: true })).toHaveCount(0);
    }

    // Escritorio: menú de la primera fila y de la ÚLTIMA, entero a la vista.
    await page.setViewportSize({ width: 1280, height: 800 });
    for (const [name, label] of [[EMPTY_NAME, "primera"], [UNTRACKED_NAME, "ultima"]] as const) {
      const trigger = page.getByRole("button", { name: `Acciones de ${name}`, exact: true });
      await trigger.click();
      const menu = page.getByRole("menu");
      await expect(menu.getByRole("menuitem")).toHaveText([t.mergeAction, t.archiveIngredient, t.deleteIngredient]);
      await expect(menu.getByRole("menuitem", { name: t.deleteIngredient, exact: true })).toHaveClass(/mp-rowmenu__item--danger/);
      await expectMenuInView(page);
      await shot(page, `06-lista-1280-menu-${label}`);
      if (label === "primera") {
        await page.keyboard.press("Escape");
        await expect(menu).toHaveCount(0);
        await expect(trigger).toBeFocused();
      } else {
        // Tocar afuera también lo cierra.
        await page.mouse.click(5, 5);
        await expect(menu).toHaveCount(0);
      }
    }
    // El insumo con historial no se puede eliminar: su menú ofrece Fusionar y Archivar.
    await page.getByRole("button", { name: `Acciones de ${HISTORY_NAME}`, exact: true }).click();
    await expect(page.getByRole("menu").getByRole("menuitem")).toHaveText([t.mergeAction, t.archiveIngredient]);
    await page.keyboard.press("Escape");

    // El panel a un ancho de tableta sigue legible.
    await page.setViewportSize({ width: 820, height: 900 });
    await actionFor(page, HISTORY_NAME).click();
    const panel = panelFor(page, HISTORY_NAME);
    await expect(rowsOf(panel)).toHaveCount(30);
    await expectNoOverflow(panel);
    await shot(page, "08-panel-820");
  } finally {
    await seed.cleanup();
  }
});

test("without the inventory module the action is not offered", async ({ page }) => {
  test.setTimeout(120_000);
  const seed = await setup(page, ["purchasing", "recipes"]);
  try {
    await expect(page.getByText(HISTORY_NAME, { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: /^Ver los movimientos de / })).toHaveCount(0);
  } finally {
    await seed.cleanup();
  }
});

