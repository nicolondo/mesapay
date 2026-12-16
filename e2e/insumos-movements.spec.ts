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
  await db.ingredient.create({ data: { restaurantId: restaurant.id, name: UNTRACKED_NAME, measureKind: "count", trackInventory: false } });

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
    expected, flourId: flour.id, purchaseId: purchase.id, orderId: order.id, qty, value,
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
      // En el celular los datos de la tarjeta (categoría, unidad…) siguen a la vista.
      const widths = await page.locator("li").filter({ has: page.getByRole("button", { name: /^Ver los movimientos de / }) })
        .evaluateAll((cards) => cards.map((card) => (card.querySelector("span.truncate") as HTMLElement).getBoundingClientRect().width));
      for (const width of widths) expect(width).toBeGreaterThan(100);
      // Y ninguna acción (Movimientos, Editar, Archivar, Eliminar) queda cortada por el borde de la tarjeta.
      const clipped = await page.locator("li").filter({ has: page.getByRole("button", { name: /^Ver los movimientos de / }) })
        .evaluateAll((cards) => cards.flatMap((card) => {
          const box = card.getBoundingClientRect();
          return [...card.querySelectorAll("button")].filter((b) => b.getBoundingClientRect().right > box.right + 1).map((b) => b.getAttribute("aria-label"));
        }));
      expect(clipped).toEqual([]);
      await expect(page.getByRole("button", { name: `Eliminar ${EMPTY_NAME}`, exact: true })).toBeVisible();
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

    // «Cargar más»: el resto, hasta la compra con su orden de compra.
    await panel.getByRole("button", { name: t.loadMore, exact: true }).click();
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
  } finally {
    await seed.cleanup();
  }
});

test("at an intermediate width the panel stays readable and the row actions fit", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "Ancho intermedio de escritorio");
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 820, height: 900 });
  const seed = await setup(page);
  try {
    const action = actionFor(page, HISTORY_NAME);
    await expect(action).toBeVisible();
    // Ninguna acción de ninguna fila se sale de la tabla ni obliga a desplazarla de lado.
    const clipped = await action.evaluate((button) => {
      const wrapper = button.closest("table")!.parentElement!;
      const box = wrapper.getBoundingClientRect();
      const out = [...wrapper.querySelectorAll("tbody button")].filter((b) => b.getBoundingClientRect().right > box.right + 1).map((b) => b.getAttribute("aria-label"));
      if (wrapper.scrollWidth > wrapper.clientWidth + 1) out.push("scroll horizontal");
      return out;
    });
    expect(clipped).toEqual([]);
    await shot(page, "05-lista-820");
    await action.click();
    const panel = panelFor(page, HISTORY_NAME);
    await expect(rowsOf(panel)).toHaveCount(30);
    await expectNoOverflow(panel);
    await shot(page, "06-panel-820");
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
