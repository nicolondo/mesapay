import { test, expect, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";
import es from "../messages/es.json";
import { readFileSync } from "node:fs";

const databaseUrl = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
test.skip(!["localhost", "127.0.0.1"].includes(databaseUrl.hostname) || !/^\/mesapay_.*validation$/.test(databaseUrl.pathname) || !/^http:\/\/localhost:/.test(process.env.PLAYWRIGHT_BASE_URL ?? ""), "Isolated local app and validation database required");
const db = new PrismaClient();
const t = es.opErp;

/**
 * Un comercio con insumos de impuesto conocido:
 *  · «Arroz…»  impuesto propio IVA 19 %;
 *  · «Aceite…» sin impuesto propio pero comprado al 5 % (historial);
 *  · «Azúcar…» sin impuesto ni compras («—»);
 *  · ocho más para que el tramo con Shift tenga de dónde agarrar.
 */
async function setup(page: Page) {
  const token = randomUUID(), password = `Tax-${token}`;
  const clientHeaders = { "x-real-ip": `127.2.${parseInt(token.slice(0, 2), 16)}.${parseInt(token.slice(2, 4), 16)}` };
  await page.setExtraHTTPHeaders(clientHeaders);
  await page.route(/^https?:\/\//, route => ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  const restaurant = await db.restaurant.create({ data: { name: "Impuesto de insumos", slug: `tax-${token}`, country: "CO", enabledModules: ["inventory", "purchasing", "recipes"] } });
  const user = await db.user.create({ data: { email: `tax-${token}@example.test`, passwordHash: await bcrypt.hash(password, 4), role: "operator", restaurantId: restaurant.id } });
  const mk = (name: string, data: Record<string, unknown> = {}) =>
    db.ingredient.create({ data: { restaurantId: restaurant.id, name, measureKind: "mass", ...data } });

  const own = await mk("Arroz con impuesto propio", { purchaseTaxIvaPct: 19 });
  const hist = await mk("Aceite con historial");
  const none = await mk("Azúcar sin nada");
  const filler = [];
  for (let n = 0; n < 8; n += 1) filler.push(await mk(`Relleno ${String(n).padStart(2, "0")}`));

  const supplier = await db.supplier.create({ data: { restaurantId: restaurant.id, name: "Proveedor" } });
  // RECIBIDA de verdad: solo lo que llegó cuenta como historial de impuesto.
  await db.purchaseOrder.create({ data: {
    restaurantId: restaurant.id, supplierId: supplier.id, number: 1,
    status: "received", receivedAt: new Date("2026-06-01"),
    items: { create: [{
      ingredientId: hist.id, qtyOrderedBase: 1000, expectedCostCents: 100_000, taxPct: 5,
      receivedQtyBase: 1000, lastReceivedAt: new Date("2026-06-01"),
    }] },
  } });

  const csrf = await (await page.request.get("/api/auth/csrf")).json();
  const login = await page.request.post("/api/auth/callback/credentials", {
    headers: { ...clientHeaders, "X-Auth-Return-Redirect": "1" },
    form: { csrfToken: csrf.csrfToken, email: user.email, password, callbackUrl: `${process.env.PLAYWRIGHT_BASE_URL}/operator/settings/insumos` },
  });
  expect(login.ok()).toBe(true);
  await page.goto("/operator/settings/insumos");
  await page.waitForLoadState("networkidle");
  return { restaurant, own, hist, none, filler, cleanup: async () => {
    await db.purchaseOrder.deleteMany({ where: { restaurantId: restaurant.id } });
    await db.user.delete({ where: { id: user.id } });
    await db.restaurant.delete({ where: { id: restaurant.id } });
  } };
}

const row = (page: Page, name: string) => page.locator("tr, li").filter({ hasText: name }).first();
/** El montaje crea una compra histórica: lo que se mide es si aparece una NUEVA. */
const countOrders = (restaurantId: string) => db.purchaseOrder.count({ where: { restaurantId } });
/** La línea de la ÚLTIMA orden creada, no la del montaje. */
async function lastOrderItem(restaurantId: string, ingredientId: string) {
  const order = await db.purchaseOrder.findFirstOrThrow({
    where: { restaurantId }, orderBy: { number: "desc" }, include: { items: true },
  });
  return order.items.find((i) => i.ingredientId === ingredientId)!;
}
/**
 * Elige un impuesto en el filtro, reintentando hasta que el valor QUEDE: un
 * select es un control de React y antes de hidratar la página el cambio no
 * se sostiene (le pasa igual al filtro de categoría, que ya existía).
 */
async function setTaxFilter(page: Page, value: string) {
  const filter = page.getByLabel(t.insTaxFilterLabel, { exact: true });
  await expect(async () => {
    await filter.selectOption(value);
    expect(await filter.inputValue()).toBe(value);
  }).toPass({ timeout: 10_000 });
}
const boxOf = (page: Page, name: string) => page.getByRole("checkbox", { name: t.bulkSelectRow.replace("{name}", name) });

test.describe("escritorio", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("la columna de impuesto distingue el propio del de la última compra", async ({ page }) => {
    const f = await setup(page);
    try {
      await expect(page.getByRole("table", { name: t.insTableLabel })).toBeVisible();
      // Propio: solo el impuesto, sin la coletilla del historial.
      await expect(row(page, f.own.name)).toContainText("IVA 19%");
      await expect(row(page, f.own.name)).not.toContainText(t.insTaxFromHistory);
      // De la última compra: el impuesto Y dicho de dónde sale.
      await expect(row(page, f.hist.name)).toContainText("IVA 5%");
      await expect(row(page, f.hist.name)).toContainText(t.insTaxFromHistory);
      // Sin ninguno: el guion.
      await expect(row(page, f.none.name)).toContainText("—");
      // La lista densa no obliga a desplazarse en horizontal.
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    } finally { await f.cleanup(); }
  });

  test("el filtro de impuesto usa el valor efectivo y se combina con la búsqueda", async ({ page }) => {
    const f = await setup(page);
    try {
      await setTaxFilter(page, "iva:19");
      await expect(page.getByText(f.own.name, { exact: true })).toBeVisible();
      await expect(page.getByText(f.hist.name, { exact: true })).toHaveCount(0);
      // «Sin definir» encuentra justo los que no tienen ninguno.
      await setTaxFilter(page, "unset");
      await expect(page.getByText(f.none.name, { exact: true })).toBeVisible();
      await expect(page.getByText(f.own.name, { exact: true })).toHaveCount(0);
      await expect(page.getByText(f.hist.name, { exact: true })).toHaveCount(0);
      // El de la última compra cae bajo SU valor, no bajo «sin definir».
      await setTaxFilter(page, "iva:5");
      await expect(page.getByText(f.hist.name, { exact: true })).toBeVisible();
    } finally { await f.cleanup(); }
  });

  test("Shift selecciona el tramo y «Aplicar impuesto» lo guarda en todos", async ({ page }) => {
    const f = await setup(page);
    try {
      const first = f.filler[1].name, last = f.filler[4].name;
      await boxOf(page, first).click();
      await boxOf(page, last).click({ modifiers: ["Shift"] });
      // El tramo son los cuatro: 1, 2, 3 y 4.
      await expect(page.getByText(t.bulkSelectedCount.replace(/.*other \{#/, "4").replace(/\}.*/, ""), { exact: false })).toBeVisible();
      for (const n of [1, 2, 3, 4]) await expect(boxOf(page, f.filler[n].name)).toBeChecked();
      await expect(boxOf(page, f.filler[0].name)).not.toBeChecked();
      await expect(boxOf(page, f.filler[5].name)).not.toBeChecked();
      // Marcar con Shift no deja texto de la página seleccionado.
      expect(await page.evaluate(() => (window.getSelection()?.toString() ?? "").trim())).toBe("");

      await page.getByRole("button", { name: t.bulkChangeTax, exact: true }).click();
      await page.getByLabel(t.insTaxFieldLabel, { exact: true }).selectOption("iva:19+inc");
      await page.getByRole("button", { name: /Aplicar a 4/ }).click();

      const ids = [1, 2, 3, 4].map((n) => f.filler[n].id);
      await expect.poll(async () => (await db.ingredient.findMany({
        where: { id: { in: ids } }, select: { purchaseTaxIvaPct: true, purchaseTaxInc: true },
      })).every((i) => i.purchaseTaxIvaPct === 19 && i.purchaseTaxInc)).toBe(true);
      // Y nadie más quedó tocado.
      expect(await db.ingredient.findUniqueOrThrow({ where: { id: f.filler[0].id } })).toMatchObject({ purchaseTaxIvaPct: null, purchaseTaxInc: false });
      await page.reload();
      await expect(row(page, f.filler[2].name)).toContainText("IVA 19%");
    } finally { await f.cleanup(); }
  });

  test("archivar en bloque archiva solo lo marcado", async ({ page }) => {
    const f = await setup(page);
    try {
      await boxOf(page, f.filler[0].name).click();
      await boxOf(page, f.filler[2].name).click({ modifiers: ["Shift"] });
      await page.getByRole("button", { name: t.bulkArchive, exact: true }).click();
      await expect.poll(async () => (await db.ingredient.findMany({
        where: { id: { in: [0, 1, 2].map((n) => f.filler[n].id) }, active: false },
      })).length).toBe(3);
      expect((await db.ingredient.findUniqueOrThrow({ where: { id: f.filler[3].id } })).active).toBe(true);
    } finally { await f.cleanup(); }
  });
});

/**
 * El efecto del impuesto del insumo donde de verdad importa: al agregarlo a
 * una orden de compra, la línea nace con ÉL y no con el de la última compra.
 * `purchase-order-form.spec.ts` cubre el caso del historial, pero su
 * aserción del impuesto queda detrás de una expectativa de formato de número
 * anterior a #630 que falla también en main, así que la precedencia nueva se
 * comprueba acá de punta a punta.
 */
/**
 * Los tres defectos que el revisor reprodujo en navegador (H6, H11, H13),
 * ahora exigiendo el comportamiento correcto.
 */
test.describe("acciones masivas con selección oculta por el filtro", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("H6: «Aplicar impuesto» abre sin elección y no borra nada hasta elegir", async ({ page }) => {
    const f = await setup(page);
    try {
      await boxOf(page, f.own.name).click();
      await boxOf(page, f.hist.name).click();
      await setTaxFilter(page, "iva:5");
      await expect(page.getByText("1 seleccionado fuera de este filtro")).toBeVisible();

      await page.getByRole("button", { name: t.bulkChangeTax, exact: true }).click();
      const picker = page.getByLabel(t.insTaxFieldLabel, { exact: true });
      // Abre en «Elige un impuesto…», no en «quitar».
      await expect(picker).toHaveValue("unchosen");
      // Y el botón no deja aplicar nada todavía.
      const apply = page.getByRole("button", { name: /Aplicar a 2/ });
      await expect(apply).toBeDisabled();
      // El recuento avisa de lo que queda fuera del filtro.
      await expect(apply).toContainText("1 fuera del filtro");

      // El insumo oculto conserva su 19 %.
      expect((await db.ingredient.findUniqueOrThrow({ where: { id: f.own.id } })).purchaseTaxIvaPct).toBe(19);

      // Al elegir, se habilita y aplica a los DOS, incluido el oculto.
      await picker.selectOption("iva:19+inc");
      await expect(apply).toBeEnabled();
      await apply.click();
      await expect.poll(async () => (await db.ingredient.findMany({
        where: { id: { in: [f.own.id, f.hist.id] } }, select: { purchaseTaxIvaPct: true, purchaseTaxInc: true },
      })).every((i) => i.purchaseTaxIvaPct === 19 && i.purchaseTaxInc)).toBe(true);
    } finally { await f.cleanup(); }
  });

  test("H6: al reabrir el panel, la elección anterior no queda cargada", async ({ page }) => {
    const f = await setup(page);
    try {
      await boxOf(page, f.hist.name).click();
      await page.getByRole("button", { name: t.bulkChangeTax, exact: true }).click();
      await page.getByLabel(t.insTaxFieldLabel, { exact: true }).selectOption("iva:19");
      // Se cierra el panel y se vuelve a abrir.
      await page.getByRole("button", { name: t.bulkChangeMeasure, exact: true }).click();
      await page.getByRole("button", { name: t.bulkChangeTax, exact: true }).click();
      await expect(page.getByLabel(t.insTaxFieldLabel, { exact: true })).toHaveValue("unchosen");
    } finally { await f.cleanup(); }
  });

  test("H11: el CSV lleva TODOS los seleccionados, también los que el filtro oculta", async ({ page }) => {
    const f = await setup(page);
    try {
      await boxOf(page, f.own.name).click();
      await boxOf(page, f.hist.name).click();
      await setTaxFilter(page, "iva:5");
      await expect(page.getByText("1 seleccionado fuera de este filtro")).toBeVisible();
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.getByRole("button", { name: t.bulkExport, exact: true }).click(),
      ]);
      const csv = readFileSync((await download.path())!, "utf8");
      expect(csv).toContain(f.hist.name);
      // El oculto por el filtro TIENE que estar: el contador decía 2.
      expect(csv).toContain(f.own.name);
      // Una fila por insumo, más la de encabezados.
      expect(csv.trim().split("\r\n")).toHaveLength(3);
    } finally { await f.cleanup(); }
  });

  test("H13: la barra masiva no deja ver la lista por debajo", async ({ page }) => {
    const f = await setup(page);
    try {
      await boxOf(page, f.hist.name).click();
      const bar = page.getByRole("region", { name: /seleccionado/ });
      await expect(bar).toBeVisible();
      const bg = await bar.evaluate((el) => getComputedStyle(el).backgroundColor);
      // Opaco: sin canal alfa por debajo de 1 no se transparenta la lista.
      const alpha = /rgba?\(([^)]+)\)/.exec(bg)?.[1].split(",").map((n) => n.trim())[3];
      expect(alpha === undefined || Number(alpha) === 1).toBe(true);
    } finally { await f.cleanup(); }
  });
});

test.describe("precedencia en la orden de compra", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("la línea nace con el impuesto del insumo, por encima del de la última compra", async ({ page }) => {
    const f = await setup(page);
    try {
      // «Aceite con historial» se compró al 5 %; le ponemos 19 % + consumo
      // en su ficha y esa debe ser la que mande.
      await db.ingredient.update({ where: { id: f.hist.id }, data: { purchaseTaxIvaPct: 19, purchaseTaxInc: true } });
      await page.goto("/operator/compras");
      await page.locator("#operator-content").getByRole("button", { name: t.newOrder, exact: true }).click();
      await page.getByTestId("oc-form").getByRole("combobox", { name: t.fieldSupplier, exact: true }).fill("Proveedor");
      await page.getByRole("option", { name: /^Proveedor/ }).click();

      const table = page.getByTestId("oc-lines-table");
      // El autofoco es solo de escritorio: se enfoca a mano.
      await table.getByRole("combobox", { name: t.ocItemOfLine.replace("{n}", "1") }).click();
      await page.keyboard.type("Aceite con historial");
      await page.keyboard.press("Enter");
      // Manda el del insumo (19 % + consumo), no el 5 % de la última compra.
      await expect(table.getByRole("combobox", { name: `${t.poTaxLabel} · ${f.hist.name}` })).toHaveValue("iva:19+inc");
    } finally { await f.cleanup(); }
  });

  test("sin impuesto en el insumo sigue mandando el de la última compra", async ({ page }) => {
    const f = await setup(page);
    try {
      await page.goto("/operator/compras");
      await page.locator("#operator-content").getByRole("button", { name: t.newOrder, exact: true }).click();
      await page.getByTestId("oc-form").getByRole("combobox", { name: t.fieldSupplier, exact: true }).fill("Proveedor");
      await page.getByRole("option", { name: /^Proveedor/ }).click();

      const table = page.getByTestId("oc-lines-table");
      // El autofoco es solo de escritorio: se enfoca a mano.
      await table.getByRole("combobox", { name: t.ocItemOfLine.replace("{n}", "1") }).click();
      await page.keyboard.type("Aceite con historial");
      await page.keyboard.press("Enter");
      await expect(table.getByRole("combobox", { name: `${t.poTaxLabel} · ${f.hist.name}` })).toHaveValue("iva:5");
    } finally { await f.cleanup(); }
  });
});

/**
 * Bloqueantes 1 y 2 de la tercera vuelta — con la carga fiscal sin resolver,
 * NINGÚN camino de guardado puede dejar una compra exenta.
 *
 * Todos comprueban lo PERSISTIDO en PostgreSQL, no solo lo que se ve.
 */
test.describe("la carga fiscal como puerta de guardado", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  /** Abre «Nueva orden» con el proveedor elegido y una línea del insumo. */
  async function openOrderWith(page: Page, supplierName: string, ingredientName: string) {
    await page.goto("/operator/compras");
    await page.locator("#operator-content").getByRole("button", { name: t.newOrder, exact: true }).click();
    await page.getByTestId("oc-form").getByRole("combobox", { name: t.fieldSupplier, exact: true }).fill(supplierName);
    await page.getByRole("option", { name: new RegExp(`^${supplierName}`) }).click();
    const table = page.getByTestId("oc-lines-table");
    // El autofoco de la primera celda es solo de escritorio: se enfoca a
    // mano para que la prueba valga igual en los dos proyectos.
    const item = table.getByRole("combobox", { name: t.ocItemOfLine.replace("{n}", "1") });
    await item.click();
    await page.keyboard.type(ingredientName);
    await page.keyboard.press("Enter");
    return table;
  }

  // El montaje ya crea una compra histórica: lo que se mide es si aparece
  // una orden NUEVA, no cuántas hay.
  const ordersOf = (restaurantId: string) =>
    db.purchaseOrder.findMany({ where: { restaurantId }, include: { items: true } });


  test("caso 1: A→B→A con las respuestas retenidas no guarda el impuesto viejo", async ({ page }) => {
    const f = await setup(page);
    try {
      const before = await countOrders(f.restaurant.id);
      const otro = await db.supplier.create({ data: { restaurantId: f.restaurant.id, name: "Segundo" } });
      // Cada solicitud es distinta: la primera de A responde, las dos
      // siguientes (B y la vuelta a A) se quedan retenidas.
      let llamadas = 0;
      const sueltas: (() => void)[] = [];
      await page.route("**/line-tax-defaults", async (route) => {
        llamadas += 1;
        if (llamadas > 1) await new Promise<void>((r) => sueltas.push(r));
        await route.continue();
      });

      const table = await openOrderWith(page, "Proveedor", f.hist.name);
      await expect(table.getByRole("combobox", { name: `${t.poTaxLabel} · ${f.hist.name}` })).toHaveValue("iva:5");

      const cambiarA = async (nombre: string) => {
        await page.getByTestId("oc-form").getByRole("button", { name: t.changeSupplier, exact: true }).click();
        await page.getByTestId("oc-form").getByRole("combobox", { name: t.fieldSupplier, exact: true }).fill(nombre);
        await page.getByRole("option", { name: new RegExp(`^${nombre}`) }).click();
      };
      await cambiarA("Segundo");
      await cambiarA("Proveedor");

      // De vuelta en A, con SU segunda respuesta todavía en vuelo: la
      // respuesta vieja de A no puede volver a parecer actual.
      await expect(page.getByTestId("oc-submit")).toBeDisabled();
      await page.keyboard.press("Control+Enter");
      await page.waitForTimeout(600);
      expect(await countOrders(f.restaurant.id)).toBe(before);
      for (const soltar of sueltas) soltar();
      void otro;
    } finally { await f.cleanup(); }
  });

  test("caso 2: «Sugerir por reorden» con el mapa pendiente no guarda 0 %", async ({ page }) => {
    const f = await setup(page);
    try {
      const before = await countOrders(f.restaurant.id);
      // El mapa llega DESPUÉS de que se pidan las sugerencias.
      let soltar: (() => void) | null = null;
      await page.route("**/line-tax-defaults", async (route) => {
        if (!soltar) await new Promise<void>((r) => { soltar = r; });
        await route.continue();
      });
      await page.goto("/operator/compras");
      await page.locator("#operator-content").getByRole("button", { name: t.newOrder, exact: true }).click();
      await page.getByTestId("oc-form").getByRole("combobox", { name: t.fieldSupplier, exact: true }).fill("Proveedor");
      await page.getByRole("option", { name: /^Proveedor/ }).click();

      // La fila SE LLENA con el mapa todavía pendiente: el catálogo carga
      // aparte. Así la puerta no se apoya en «no hay nada escrito».
      const table = page.getByTestId("oc-lines-table");
      await table.getByRole("combobox", { name: t.ocItemOfLine.replace("{n}", "1") }).click();
      await page.keyboard.type(f.hist.name);
      await page.keyboard.press("Enter");
      const celda = table.getByRole("combobox", { name: `${t.poTaxLabel} · ${f.hist.name}` });
      // La celda dice que está calculando, no «Sin impuesto».
      await expect(celda).toBeDisabled();

      // Con la fila llena y el mapa pendiente, sigue sin poder guardarse.
      await expect(page.getByTestId("oc-submit")).toBeDisabled();
      await page.keyboard.press("Control+Enter");
      await page.waitForTimeout(500);
      expect(await countOrders(f.restaurant.id)).toBe(before);

      await expect.poll(() => soltar !== null).toBe(true);
      soltar!();
      // Al llegar el mapa, la fila muestra su impuesto de verdad.
      await expect(celda).toHaveValue("iva:5");
      await expect(page.getByTestId("oc-submit")).toBeEnabled();
    } finally { await f.cleanup(); }
  });

  test("caso 3: «Deshacer» no restaura filas con impuesto viejo", async ({ page }) => {
    const f = await setup(page);
    try {
      const table = await openOrderWith(page, "Proveedor", f.hist.name);
      const celda = table.getByRole("combobox", { name: `${t.poTaxLabel} · ${f.hist.name}` });
      await expect(celda).toHaveValue("iva:5");

      // Se añaden los habituales y se deshace: la fila que ya estaba
      // conserva su impuesto DERIVADO, no una copia vieja.
      const habituales = page.getByRole("button", { name: t.ocHabituals, exact: true });
      if (await habituales.count()) {
        await habituales.first().click();
        await page.waitForTimeout(400);
        const deshacer = page.getByRole("button", { name: t.ocUndo, exact: true });
        if (await deshacer.count()) {
          await deshacer.first().click();
          await page.waitForTimeout(400);
        }
      }
      await expect(celda).toHaveValue("iva:5");
      await expect(page.getByTestId("oc-submit")).toBeEnabled();
    } finally { await f.cleanup(); }
  });

  test("caso 4: un código fiscal DESCONOCIDO no se guarda como 0 %", async ({ page }) => {
    const f = await setup(page);
    try {
      const before = await countOrders(f.restaurant.id);
      await page.route("**/line-tax-defaults", (route) =>
        route.fulfill({ status: 200, contentType: "application/json", body: '{"defaults":{"x":"ilegible"}}' }));
      await openOrderWith(page, "Proveedor", f.hist.name);
      await expect(page.getByRole("alert").filter({ hasText: t.ocTaxDefaultsFailed })).toBeVisible();
      await expect(page.getByTestId("oc-submit")).toBeDisabled();
      await page.keyboard.press("Control+Enter");
      await page.waitForTimeout(600);
      expect(await countOrders(f.restaurant.id)).toBe(before);
    } finally { await f.cleanup(); }
  });

  test("un 503 bloquea el botón Y el atajo de teclado", async ({ page }) => {
    const f = await setup(page);
    try {
      const before = await countOrders(f.restaurant.id);
      await page.route("**/line-tax-defaults", (route) => route.fulfill({ status: 503, body: "{}" }));
      await openOrderWith(page, "Proveedor", f.hist.name);
      await expect(page.getByRole("alert").filter({ hasText: t.ocTaxDefaultsFailed })).toBeVisible();
      await expect(page.getByTestId("oc-submit")).toBeDisabled();

      // El atajo tiene que respetar la MISMA puerta que el botón.
      await page.keyboard.press("Control+Enter");
      await page.keyboard.press("Meta+Enter");
      await page.waitForTimeout(700);
      expect(await countOrders(f.restaurant.id)).toBe(before);
    } finally { await f.cleanup(); }
  });

  test("un 200 con el cuerpo ILEGIBLE no es «sin impuesto»", async ({ page }) => {
    const f = await setup(page);
    try {
      const before = await countOrders(f.restaurant.id);
      await page.route("**/line-tax-defaults", (route) =>
        route.fulfill({ status: 200, contentType: "application/json", body: '{"defaults":"esto no es un mapa"}' }));
      await openOrderWith(page, "Proveedor", f.hist.name);
      await expect(page.getByRole("alert").filter({ hasText: t.ocTaxDefaultsFailed })).toBeVisible();
      await expect(page.getByTestId("oc-submit")).toBeDisabled();
      await page.keyboard.press("Control+Enter");
      await page.waitForTimeout(700);
      expect(await countOrders(f.restaurant.id)).toBe(before);
    } finally { await f.cleanup(); }
  });

  test("con la respuesta RETENIDA, «Reintentar» no habilita el guardado", async ({ page }) => {
    const f = await setup(page);
    try {
      const before = await countOrders(f.restaurant.id);
      let release: (() => void) | null = null;
      let failFirst = true;
      await page.route("**/line-tax-defaults", async (route) => {
        if (failFirst) {
          failFirst = false;
          await route.fulfill({ status: 503, body: "{}" });
          return;
        }
        // Segunda vuelta: se queda en vuelo hasta que la soltemos.
        await new Promise<void>((resolve) => { release = resolve; });
        await route.continue();
      });
      await openOrderWith(page, "Proveedor", f.hist.name);
      await expect(page.getByTestId("oc-tax-retry")).toBeVisible();
      await page.getByTestId("oc-tax-retry").click();
      // Pendiente: ni aviso de fallo ni guardado posible.
      await expect(page.getByTestId("oc-submit")).toBeDisabled();
      await page.keyboard.press("Control+Enter");
      await page.waitForTimeout(500);
      expect(await countOrders(f.restaurant.id)).toBe(before);

      // Al soltarla, se resuelve y ya se puede guardar con su impuesto.
      await expect.poll(() => release !== null).toBe(true);
      release!();
      const table = page.getByTestId("oc-lines-table");
      await expect(table.getByRole("combobox", { name: `${t.poTaxLabel} · ${f.hist.name}` })).toHaveValue("iva:5");
      await expect(page.getByTestId("oc-submit")).toBeEnabled();
    } finally { await f.cleanup(); }
  });

  test("al cambiar de proveedor, la línea NO sigue mostrando el impuesto del anterior", async ({ page }) => {
    const f = await setup(page);
    try {
      const otro = await db.supplier.create({ data: { restaurantId: f.restaurant.id, name: "Segundo" } });
      // La consulta fiscal de B se queda en vuelo: durante esa ventana la
      // línea no puede seguir enseñando el 5 % que era de A.
      let release: (() => void) | null = null;
      await page.route("**/line-tax-defaults", async (route) => {
        if (route.request().url().includes(otro.id)) {
          await new Promise<void>((resolve) => { release = resolve; });
        }
        await route.continue();
      });

      const table = await openOrderWith(page, "Proveedor", f.hist.name);
      const taxCell = table.getByRole("combobox", { name: `${t.poTaxLabel} · ${f.hist.name}` });
      await expect(taxCell).toHaveValue("iva:5");

      await page.getByTestId("oc-form").getByRole("button", { name: t.changeSupplier, exact: true }).click();
      await page.getByTestId("oc-form").getByRole("combobox", { name: t.fieldSupplier, exact: true }).fill("Segundo");
      await page.getByRole("option", { name: /^Segundo/ }).click();

      // Con la respuesta de B retenida: ni el 5 % de A, ni guardado posible.
      await expect(taxCell).not.toHaveValue("iva:5");
      await expect(page.getByTestId("oc-submit")).toBeDisabled();
      await expect.poll(() => release !== null).toBe(true);
      release!();
    } finally { await f.cleanup(); }
  });

  test("si falla una consulta AUXILIAR, no se guarda con el impuesto del proveedor viejo", async ({ page }) => {
    const f = await setup(page);
    try {
      // B existe y tiene su propio impuesto; su FICHA de precios falla.
      const previas = (await ordersOf(f.restaurant.id)).map((o) => o.id);
      const otro = await db.supplier.create({ data: { restaurantId: f.restaurant.id, name: "Segundo" } });
      await page.route(`**/api/operator/suppliers/${otro.id}`, (route) => route.fulfill({ status: 503, body: "{}" }));

      const table = await openOrderWith(page, "Proveedor", f.hist.name);
      await expect(table.getByRole("combobox", { name: `${t.poTaxLabel} · ${f.hist.name}` })).toHaveValue("iva:5");

      // Se cambia a B: su ficha falla, pero lo fiscal es independiente.
      await page.getByTestId("oc-form").getByRole("button", { name: t.changeSupplier, exact: true }).click();
      await page.getByTestId("oc-form").getByRole("combobox", { name: t.fieldSupplier, exact: true }).fill("Segundo");
      await page.getByRole("option", { name: /^Segundo/ }).click();
      await page.waitForTimeout(900);

      // Lo que NO puede pasar: guardar la línea con el 5 % de A.
      await page.keyboard.press("Control+Enter");
      await page.waitForTimeout(700);
      const nuevas = (await ordersOf(f.restaurant.id)).filter((o) => !previas.includes(o.id));
      for (const order of nuevas) {
        for (const item of order.items) expect(item.taxPct, "guardó el IVA del proveedor anterior").not.toBe(5);
      }
    } finally { await f.cleanup(); }
  });
});

/**
 * Quinta vuelta — la ventana entre lo que se VE y lo que se guarda, y la
 * vuelta al impuesto sugerido. Todo comprobando lo persistido.
 */
test.describe("lo mostrado y lo guardado", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  async function abrirOrden(page: Page, nombre: string) {
    await page.goto("/operator/compras");
    await page.locator("#operator-content").getByRole("button", { name: t.newOrder, exact: true }).click();
    await page.getByTestId("oc-form").getByRole("combobox", { name: t.fieldSupplier, exact: true }).fill("Proveedor");
    await page.getByRole("option", { name: /^Proveedor/ }).click();
    const table = page.getByTestId("oc-lines-table");
    await table.getByRole("combobox", { name: t.ocItemOfLine.replace("{n}", "1") }).click();
    await page.keyboard.type(nombre);
    await page.keyboard.press("Enter");
    // Cantidad y precio con sus propias celdas: pulsar Enter añadiría filas.
    await table.getByRole("textbox", { name: `${t.fieldQty} · ${nombre}` }).fill("1");
    await table.getByRole("textbox", { name: `${t.ocColPrice} · ${nombre}` }).fill("1000");
    return table;
  }

  test("si el impuesto cambia entre lo mostrado y guardar: 409, nada guardado, y segunda confirmación", async ({ page }) => {
    const f = await setup(page);
    try {
      const antes = await countOrders(f.restaurant.id);
      const table = await abrirOrden(page, f.hist.name);
      const celda = table.getByRole("combobox", { name: `${t.poTaxLabel} · ${f.hist.name}` });
      await expect(celda).toHaveValue("iva:5");

      // A espaldas de la pantalla, el insumo pasa a 19 %.
      await db.ingredient.update({ where: { id: f.hist.id }, data: { purchaseTaxIvaPct: 19 } });

      await page.getByTestId("oc-submit").click();
      // No se guardó nada y se avisa.
      await expect(page.getByText(/impuesto sugerido/i)).toBeVisible();
      expect(await countOrders(f.restaurant.id)).toBe(antes);
      // La celda ya muestra el valor NUEVO: el operador lo ve antes de guardar.
      await expect(celda).toHaveValue("iva:19");

      // Segunda confirmación: ahora sí, y con el impuesto que se mostró.
      await page.getByTestId("oc-submit").click();
      await expect.poll(() => countOrders(f.restaurant.id)).toBe(antes + 1);
      expect((await lastOrderItem(f.restaurant.id, f.hist.id)).taxPct).toBe(19);
    } finally { await f.cleanup(); }
  });

  test("«Usar el sugerido» vuelve al impuesto de la regla sin tocar la cantidad", async ({ page }) => {
    const f = await setup(page);
    try {
      const antes = await countOrders(f.restaurant.id);
      const table = await abrirOrden(page, f.hist.name);
      const celda = table.getByRole("combobox", { name: `${t.poTaxLabel} · ${f.hist.name}` });
      const cantidad = table.getByRole("textbox", { name: `${t.fieldQty} · ${f.hist.name}` });
      await cantidad.fill("7");

      // Se elige un impuesto a mano…
      await celda.selectOption("iva:19");
      await expect(celda).toHaveValue("iva:19");
      // …y se vuelve al sugerido desde el propio selector.
      await celda.selectOption("__suggested__");
      await expect(celda).toHaveValue("iva:5");
      // La cantidad digitada NO se tocó (antes había que reelegir el
      // producto y volvía a 1).
      await expect(cantidad).toHaveValue("7");
      // Y la fila volvió a ser SUGERIDA de verdad, no «editada con el mismo
      // valor»: la opción de volver al sugerido ya no se ofrece…
      await expect(celda.locator('option[value="__suggested__"]')).toHaveCount(0);
      // …y el servidor la trata como sugerida: si el catálogo cambia, avisa
      // en vez de guardar en silencio.
      await db.ingredient.update({ where: { id: f.hist.id }, data: { purchaseTaxIvaPct: 19 } });
      await page.getByTestId("oc-submit").click();
      await expect(page.getByText(/impuesto sugerido/i)).toBeVisible();
      expect(await countOrders(f.restaurant.id)).toBe(antes);
      await expect(celda).toHaveValue("iva:19");

      // Segunda confirmación: se guarda lo que ahora se muestra, y la
      // cantidad digitada sigue intacta de principio a fin.
      await page.getByTestId("oc-submit").click();
      await expect.poll(() => countOrders(f.restaurant.id)).toBe(antes + 1);
      const item = await lastOrderItem(f.restaurant.id, f.hist.id);
      expect(item.taxPct).toBe(19);
      expect(item.qtyOrderedBase).toBe(7000);
    } finally { await f.cleanup(); }
  });
});

test.describe("celular", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("la tarjeta compacta muestra el impuesto y no es una tabla apretada", async ({ page }) => {
    const f = await setup(page);
    try {
      await expect(page.getByRole("table", { name: t.insTableLabel })).toHaveCount(0);
      await expect(row(page, f.own.name)).toContainText("IVA 19%");
      await expect(row(page, f.hist.name)).toContainText(t.insTaxFromHistory);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
      // Sigue cabiendo lo esencial: editar y archivar, al abrir el detalle.
      await page.getByRole("button", { name: t.insRowDetails.replace("{name}", f.own.name) }).click();
      await expect(page.getByRole("button", { name: t.editIngredientNamed.replace("{name}", f.own.name) })).toBeVisible();
    } finally { await f.cleanup(); }
  });
});
