import { test, expect, type Page, type Request } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";

/**
 * EL POS DE MOSTRADOR, de punta a punta, en un restaurante DE MESAS.
 *
 * Ese es el caso difícil: un comercio de mesas con la caja encendida.
 * Lo que se verifica es que el cajero puede armar el tiquete y que esa
 * venta NO se cuela en ninguna pantalla del salón.
 *
 * El interruptor se enciende escribiendo la columna `posEnabled` de este
 * comercio de prueba. No hay ninguna otra forma: `POS_SCREEN_SHIPPED`
 * sigue en false, así que la ruta que enciende el POS la rechaza, y en
 * producción la pantalla es inalcanzable. Ver src/lib/pos/posTableKind.ts.
 */
const application = new URL(process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3411");
const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
test.skip(
  !["localhost", "127.0.0.1"].includes(application.hostname) ||
    !["localhost", "127.0.0.1"].includes(database.hostname) ||
    !/^\/mesapay_.*validation$/.test(database.pathname),
  "El POS de caja necesita servicios locales aislados",
);
test.setTimeout(120_000);
test.use({ actionTimeout: 15_000, navigationTimeout: 60_000 });

const db = new PrismaClient();
const tenants = new Set<string>();

async function fixture(page: Page, over: { salesTaxKind?: string; salesTaxPct?: number } = {}) {
  const uid = randomUUID();
  // Restaurante DE MESAS con la caja encendida: el caso que hay que cuidar.
  const restaurant = await db.restaurant.create({
    data: {
      name: "POS caja validation",
      slug: `pos-caja-${uid}`,
      serviceMode: "table",
      posEnabled: true,
      salesTaxKind: over.salesTaxKind ?? "inc",
      salesTaxPct: over.salesTaxPct ?? 8,
      kitchenAutoFire: false,
      barPrintEnabled: false,
      kitchenPrintEnabled: false,
    },
  });
  tenants.add(restaurant.id);
  const user = await db.user.create({
    data: {
      restaurantId: restaurant.id,
      email: `pos-caja-${uid}@example.test`,
      name: "Cajera de prueba",
      role: "operator",
      passwordHash: await bcrypt.hash(uid, 4),
    },
  });
  // Una mesa del salón con su cuenta abierta: tiene que seguir saliendo.
  const salonTable = await db.table.create({
    data: { restaurantId: restaurant.id, number: 7, label: "Terraza", qrToken: randomUUID() },
  });
  const category = await db.category.create({
    data: { restaurantId: restaurant.id, label: "Café", slug: `cafe-${uid}` },
  });
  const simple = await db.menuItem.create({
    data: {
      restaurantId: restaurant.id, categoryId: category.id,
      name: "Tinto campesino", priceCents: 280_000,
    },
  });
  const conOpciones = await db.menuItem.create({
    data: {
      restaurantId: restaurant.id, categoryId: category.id,
      name: "Capuchino", priceCents: 720_000,
      modifiers: [
        {
          id: "tam", label: "Tamaño", type: "radio", required: true,
          opts: [{ label: "Mediano" }, { label: "Grande", priceDeltaCents: 140_000 }],
        },
      ],
    },
  });
  const agotado = await db.menuItem.create({
    data: {
      restaurantId: restaurant.id, categoryId: category.id,
      name: "Affogato", priceCents: 1_190_000, available: false,
    },
  });

  await page.route(/^https?:\/\//, (route) =>
    ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname)
      ? route.continue()
      : route.abort(),
  );
  const headers = {
    "x-real-ip": `127.7.${parseInt(uid.slice(0, 2), 16)}.${parseInt(uid.slice(2, 4), 16)}`,
  };
  await page.setExtraHTTPHeaders(headers);
  await page.context().addCookies([
    { name: "MESAPAY_LOCALE", value: "es", domain: application.hostname, path: "/" },
  ]);
  const csrf = await (await page.request.get("/api/auth/csrf")).json();
  const login = await page.request.post("/api/auth/callback/credentials", {
    headers: { ...headers, "X-Auth-Return-Redirect": "1" },
    form: {
      csrfToken: csrf.csrfToken,
      email: user.email,
      password: uid,
      callbackUrl: `${application.origin}/operator/caja`,
    },
  });
  expect(login.ok()).toBe(true);
  /** Vuelve a iniciar sesión, para probar la caducidad de verdad. */
  const relogin = async () => {
    const fresh = await (await page.request.get("/api/auth/csrf")).json();
    const again = await page.request.post("/api/auth/callback/credentials", {
      headers: { ...headers, "X-Auth-Return-Redirect": "1" },
      form: {
        csrfToken: fresh.csrfToken,
        email: user.email,
        password: uid,
        callbackUrl: `${application.origin}/operator/caja`,
      },
    });
    expect(again.ok()).toBe(true);
  };
  return { restaurant, salonTable, simple, conOpciones, agotado, user, relogin };
}

test.afterAll(async () => {
  for (const id of tenants) {
    await db.order.deleteMany({ where: { restaurantId: id } });
    await db.table.deleteMany({ where: { restaurantId: id } });
    await db.restaurant.deleteMany({ where: { id } });
  }
  await db.$disconnect();
});

const caja = (page: Page) => page.goto("/operator/caja");
const search = (page: Page) =>
  page.getByLabel("Buscar un producto").locator("visible=true");
/**
 * Todo se busca entre lo VISIBLE. Durante un `router.refresh()` el árbol
 * viejo y el nuevo conviven un instante, así que una consulta a secas
 * puede pescar dos copias del mismo campo; el usuario sólo ve una.
 */
const nameField = (page: Page) =>
  page.getByPlaceholder("Escribe el nombre del cliente").locator("visible=true");
const btn = (page: Page, name: RegExp) =>
  page.getByRole("button", { name }).locator("visible=true");

/**
 * En una pantalla angosta el tiquete arranca PLEGADO: el nombre y las
 * acciones secundarias viven dentro. Esto lo abre si hace falta; en una
 * caja ancha no hay nada que abrir.
 */
async function abrirCajon(page: Page) {
  // Entre lo VISIBLE y la primera, como todo acá: durante un
  // `router.refresh()` (el Salón refresca solo) el árbol viejo y el
  // nuevo conviven un instante y hay dos copias del mismo cajón.
  const nombre = nameField(page).first();
  if (await nombre.isVisible()) return;
  await page.locator("[data-pos-dock] button").locator("visible=true").first().click();
  await expect(nombre).toBeVisible();
}

/**
 * Espera a que la pantalla esté QUIETA. Durante un `router.refresh()`
 * conviven el árbol viejo y el nuevo, y un toque puede caer en el que
 * está a punto de desaparecer.
 */
async function quieto(page: Page) {
  await expect.poll(() => page.locator("[data-pos-dock]").count(), { timeout: 15_000 }).toBe(1);
}

/** Lo contrario: vuelve a plegar el cajón para dejar ver la rejilla. */
async function cerrarCajon(page: Page) {
  const nombre = nameField(page).first();
  if (!(await nombre.isVisible())) return;
  const plegar = page.locator("[data-pos-dock] button").locator("visible=true").first();
  if ((await plegar.getAttribute("aria-expanded")) !== "true") return;
  await plegar.click();
  await expect(nombre).toBeHidden();
}

/**
 * «Guardar y seguir» y esperar a que el pedido haya VIAJADO. El rótulo
 * del tiquete sale del estado local, así que aparece al teclear el
 * nombre: esperar por él no probaría nada.
 */
async function guardar(page: Page) {
  await abrirCajon(page);
  const enviado = page.waitForResponse(
    (r) => /\/api\/tenant\/[^/]+\/orders$/.test(r.url()) && r.request().method() === "POST",
    { timeout: 30_000 },
  );
  await btn(page, /Guardar y seguir/).click();
  expect((await enviado).ok()).toBe(true);
  // Al guardar, la caja refresca los datos del servidor. Se le da tiempo
  // a ese refresco para que no choque con la siguiente navegación.
  await expect(btn(page, /Nuevo tiquete/)).toBeVisible();
  await page.waitForTimeout(800);
}

test("el cajero arma un tiquete y la venta no toca el salón", async ({ page }) => {
  const { restaurant, salonTable } = await fixture(page);
  await caja(page);
  await expect(search(page)).toBeVisible();

  // Un plato SIN opciones entra de un toque.
  await btn(page, /Tinto campesino/).click();
  await expect(btn(page, /^Cobrar \$/)).toBeEnabled();

  // Un plato CON opciones abre la hoja y no entra hasta elegir.
  await btn(page, /Capuchino/).click();
  const hoja = page.locator('[role="dialog"]').locator("visible=true");
  await expect(hoja).toBeVisible();
  await expect(hoja.getByRole("button", { name: /^Elige/ }).locator("visible=true")).toBeDisabled();
  await hoja.getByRole("radio", { name: /Grande/ }).locator("visible=true").click();
  await hoja.getByRole("button", { name: /^Agregar ·/ }).locator("visible=true").click();
  await expect(hoja).toBeHidden();

  // Un plato AGOTADO no se puede marcar.
  await expect(btn(page, /Affogato/)).toBeDisabled();

  await abrirCajon(page);
  await nameField(page).fill("Laura");
  await guardar(page);

  // ── La venta existe, es de caja y es PREPAGO ──
  const order = await db.order.findFirstOrThrow({
    where: { restaurantId: restaurant.id, table: { kind: "pos" } },
    include: { table: true, rounds: true },
  });
  expect(order.customerName).toBe("Laura");
  expect(order.table.number).toBeLessThanOrEqual(-1000);
  expect(order.status).toBe("open");
  // La ronda nace "open": la cocina no la ve hasta que entre la plata.
  expect(order.rounds.every((r) => r.status === "open")).toBe(true);

  // ── Y NO se cuela en ninguna pantalla del salón ──
  await page.goto("/operator/tables");
  // La mesa del salón sigue ahí; el tiquete de caja no aparece.
  await expect(page.getByText("Terraza").first()).toBeVisible();
  await expect(page.getByText(String(order.table.number))).toHaveCount(0);

  await page.goto("/operator/serve");
  await expect(page.getByText(String(order.table.number))).toHaveCount(0);

  await page.goto("/terminal");
  await expect(page.getByText(String(order.table.number))).toHaveCount(0);

  // La mesa del salón sigue siendo la única del plano.
  const floor = await db.table.findMany({
    where: { restaurantId: restaurant.id, kind: "standard" },
    select: { id: true },
  });
  expect(floor.map((t) => t.id)).toEqual([salonTable.id]);
});

test("dos tiquetes a la vez: la fila de gente del mostrador", async ({ page }) => {
  const { restaurant } = await fixture(page);
  await caja(page);

  await btn(page, /Tinto campesino/).click();
  await abrirCajon(page);
  await nameField(page).fill("Laura");
  await btn(page, /Nuevo tiquete/).click();

  await btn(page, /Tinto campesino/).click();
  await abrirCajon(page);
  await nameField(page).fill("Carlos");
  await expect(btn(page, /Laura/)).toBeVisible();
  await expect(btn(page, /Carlos/)).toBeVisible();

  await guardar(page);

  // Cada tiquete guardado tiene SU fila: no comparten cuenta.
  const orders = await db.order.findMany({
    where: { restaurantId: restaurant.id, table: { kind: "pos" } },
    include: { table: true },
  });
  expect(orders.length).toBeGreaterThanOrEqual(1);
  const rows = new Set(orders.map((o) => o.tableId));
  expect(rows.size).toBe(orders.length);
});

test("retomar un tiquete guardado NO vuelve a mandar lo mismo", async ({ page }) => {
  const { restaurant } = await fixture(page);
  await caja(page);

  await btn(page, /Tinto campesino/).click();
  await abrirCajon(page);
  await nameField(page).fill("Laura");
  await guardar(page);

  const order = await db.order.findFirstOrThrow({
    where: { restaurantId: restaurant.id, table: { kind: "pos" } },
    include: { rounds: true, items: true },
  });
  expect(order.rounds).toHaveLength(1);

  // Se vuelve al tiquete guardado y se guarda otra vez. Antes, el
  // carrito seguía creyendo que su Tinto estaba sin mandar y lo mandaba
  // de nuevo: dos rondas del mismo plato y el doble de plata.
  await page.getByRole("button", { name: /Laura/ }).locator("visible=true").first().click();
  await abrirCajon(page);
  await btn(page, /Guardar y seguir/).click();
  await page.waitForTimeout(1200);

  const despues = await db.order.findUniqueOrThrow({
    where: { id: order.id },
    include: { rounds: true, items: true },
  });
  expect(despues.rounds).toHaveLength(1);
  expect(despues.items).toHaveLength(1);
  expect(despues.subtotalCents).toBe(order.subtotalCents);
});

/**
 * UNA OPERACIÓN A LA VEZ. Con el guardado en vuelo la caja está
 * congelada: no entra ni sale nada. Antes aceptaba un segundo café,
 * mostraba $5.600 y abría el checkout con uno de $2.800.
 */
test("cobrar con el guardado lento cobra exactamente lo que muestra", async ({ page }) => {
  const { restaurant } = await fixture(page);
  await caja(page);
  await expect(search(page)).toBeVisible();

  let lento = true;
  await page.route(/\/api\/tenant\/[^/]+\/orders$/, async (route) => {
    if (lento && route.request().method() === "POST") {
      lento = false;
      await new Promise((r) => setTimeout(r, 1500));
    }
    await route.continue();
  });

  await btn(page, /Tinto campesino/).click();
  await abrirCajon(page);
  await nameField(page).fill("Red");
  const mostrado = await btn(page, /^Cobrar \$/).innerText();
  await btn(page, /^Cobrar \$/).click();

  // Mientras viaja: nada se puede tocar.
  await page.waitForTimeout(400);
  await btn(page, /Tinto campesino/).click({ force: true }).catch(() => undefined);
  await expect(page.locator("#pos-customer-name")).toBeDisabled();

  // Sólo con el guardado confirmado se navega al cobro.
  await page.waitForURL(/\/pay\//, { timeout: 20_000 });
  const order = await db.order.findFirstOrThrow({
    where: { restaurantId: restaurant.id, table: { kind: "pos" } },
    include: { items: true },
  });
  expect(order.items).toHaveLength(1);
  expect(order.subtotalCents).toBe(280_000);
  // Lo que ofrecía cobrar la caja es lo que hay en la base.
  expect(mostrado.replace(/\D/g, "")).toBe("2800");
  expect(page.url()).toContain(order.id);
});

/**
 * UN RECHAZO DEFINITIVO devuelve el lote al carrito, editable y con el
 * motivo a la vista. Antes quedaba atrapado: no había forma de quitarlo
 * y cada guardado repetía el mismo 400.
 */
test("un plato agotado devuelve el lote al carrito y se puede quitar", async ({ page }) => {
  const { restaurant, agotado } = await fixture(page);
  // Disponible al cargar la pantalla…
  await db.menuItem.update({ where: { id: agotado.id }, data: { available: true } });
  await caja(page);
  await expect(search(page)).toBeVisible();

  await btn(page, /Tinto campesino/).click();
  await btn(page, /Affogato/).click();
  // …y agotado DESPUÉS de marcarlo: el servidor rebota el envío entero.
  await db.menuItem.update({ where: { id: agotado.id }, data: { available: false } });

  await abrirCajon(page);
  await btn(page, /Guardar y seguir/).click();
  await expect(page.getByText(/ya no está disponible/).first()).toBeVisible();

  // El lote volvió entero y editable: se quita el agotado y se sigue.
  const quitar = page.getByRole("button", { name: "Quitar uno" }).locator("visible=true");
  await expect(quitar).toHaveCount(2);
  await quitar.last().click();
  await guardar(page);

  // Y en UNA sola cuenta: el rechazo no deja un tiquete huérfano.
  const posOrders = await db.order.findMany({
    where: { restaurantId: restaurant.id, table: { kind: "pos" } },
    include: { items: true },
  });
  expect(posOrders).toHaveLength(1);
  expect(posOrders[0].items.map((i) => i.nameSnapshot)).toEqual(["Tinto campesino"]);
});

/**
 * UN DESENLACE INCIERTO no devuelve el lote al carrito —la petición
 * pudo confirmarse igual— y la única salida es reenviar la MISMA copia
 * con el MISMO token. Nunca dos rondas.
 */
test("sin respuesta, reintentar confirma UNA sola ronda", async ({ page }) => {
  const { restaurant } = await fixture(page);
  await caja(page);
  await expect(search(page)).toBeVisible();

  // Las dos primeras llegan al servidor y su respuesta se pierde: el
  // intento y su reintento automático. La tercera es la del cajero.
  let perdidas = 0;
  await page.route(/\/api\/tenant\/[^/]+\/orders$/, async (route) => {
    if (perdidas < 2 && route.request().method() === "POST") {
      perdidas += 1;
      await route.fetch();
      await route.abort("connectionreset");
      return;
    }
    await route.continue();
  });

  await btn(page, /Tinto campesino/).click();
  await abrirCajon(page);
  await btn(page, /Guardar y seguir/).click();

  const reintentar = btn(page, /Reintentar el envío/);
  await expect(reintentar).toBeVisible({ timeout: 20_000 });
  // El lote NO volvió al carrito: sigue congelado y contando.
  await expect(btn(page, /^Cobrar \$ ?2.800/)).toBeVisible();
  await reintentar.click();
  await expect(reintentar).toBeHidden({ timeout: 20_000 });

  const order = await db.order.findFirstOrThrow({
    where: { restaurantId: restaurant.id, table: { kind: "pos" } },
    include: { rounds: true, items: true },
  });
  expect(order.rounds).toHaveLength(1);
  expect(order.items).toHaveLength(1);
  expect(order.subtotalCents).toBe(280_000);
});

/**
 * UNA OPERACIÓN A LA VEZ EN TODA LA CAJA. Con un lote sin resolver no se
 * abre otra ficha ni se marca nada: dejar las demás vivas fue lo que
 * acabó ofreciendo cobrar el doble de lo que había en la base.
 */
test("con un lote sin resolver, la caja entera queda bloqueada", async ({ page }) => {
  const { restaurant } = await fixture(page);
  await caja(page);
  await expect(search(page)).toBeVisible();

  let perdidas = 0;
  await page.route(/\/api\/tenant\/[^/]+\/orders$/, async (route) => {
    if (perdidas < 2 && route.request().method() === "POST") {
      perdidas += 1;
      await route.fetch();
      await route.abort("connectionreset");
      return;
    }
    await route.continue();
  });

  await btn(page, /Tinto campesino/).click();
  await abrirCajon(page);
  await nameField(page).fill("Red");
  await btn(page, /Guardar y seguir/).click();
  await expect(btn(page, /Reintentar el envío/)).toBeVisible({ timeout: 20_000 });

  // Nada se puede tocar: ni abrir otra ficha, ni marcar, ni cobrar.
  await expect(btn(page, /Nuevo tiquete/)).toBeDisabled();
  await expect(btn(page, /^Cobrar \$/)).toBeDisabled();
  await expect(nameField(page).first()).toBeDisabled();
  await cerrarCajon(page);
  await expect(btn(page, /Capuchino/)).toBeDisabled();

  // Y en cuanto se resuelve, la caja vuelve: UNA sola ronda.
  await abrirCajon(page);
  await btn(page, /Reintentar el envío/).click();
  await expect(btn(page, /Reintentar el envío/)).toBeHidden({ timeout: 20_000 });
  // Tras resolverse la pantalla refresca: se espera a que quede quieta.
  await quieto(page);
  await expect(btn(page, /Nuevo tiquete/)).toBeEnabled();

  const order = await db.order.findFirstOrThrow({
    where: { restaurantId: restaurant.id, customerName: "Red" },
    include: { rounds: true },
  });
  expect(order.rounds).toHaveLength(1);
  expect(order.subtotalCents).toBe(280_000);
});

/**
 * EL IMPORTE VIGENTE. Antes de abrir el cobro, la caja le pregunta al
 * servidor cuánto va a pedir el checkout. Un cobro NORMAL no puede
 * pedir confirmación por eso: si el número de la caja y el del checkout
 * no fueran la misma magnitud, cada venta la pediría.
 */
for (const [etiqueta, over] of [
  ["con impuesto incluido", { salesTaxKind: "inc", salesTaxPct: 8 }],
  ["con impuesto añadido", { salesTaxKind: "iva", salesTaxPct: 19 }],
  ["sin impuesto", { salesTaxKind: "none", salesTaxPct: 0 }],
] as const) {
  test(`un cobro normal ${etiqueta} no pide confirmar el total`, async ({ page }) => {
    const { restaurant } = await fixture(page, over);
    await caja(page);
    await expect(search(page)).toBeVisible();

    await btn(page, /Tinto campesino/).click();
    await btn(page, /^Cobrar \$/).click();
    await page.waitForURL(/\/pay\//, { timeout: 20_000 });

    const order = await db.order.findFirstOrThrow({
      where: { restaurantId: restaurant.id, table: { kind: "pos" } },
    });
    expect(page.url()).toContain(order.id);
  });
}

test("un cobro con un CARGO DE SERVICIO en la cuenta tampoco lo pide", async ({ page }) => {
  const { restaurant, simple } = await fixture(page);
  await caja(page);
  await expect(search(page)).toBeVisible();

  await btn(page, /Tinto campesino/).click();
  await abrirCajon(page);
  await guardar(page);

  // Un cargo suelto entra en la cuenta por otro camino (una línea más).
  const order = await db.order.findFirstOrThrow({
    where: { restaurantId: restaurant.id, table: { kind: "pos" } },
  });
  await db.orderItem.create({
    data: {
      orderId: order.id, menuItemId: simple.id, qty: 1,
      nameSnapshot: "Servicio", priceCentsSnapshot: 100_000,
    },
  });
  await db.order.update({
    where: { id: order.id },
    data: { subtotalCents: 380_000, totalCents: 380_000 },
  });

  // Al volver al tiquete, la caja ya muestra el importe del servidor.
  await page.reload();
  await quieto(page);
  await page.getByRole("button", { name: /\$ ?3.800/ }).locator("visible=true").first().click();
  await expect(btn(page, /^Cobrar \$ ?3.800/)).toBeVisible();
  await btn(page, /^Cobrar \$ ?3.800/).click();
  await page.waitForURL(/\/pay\//, { timeout: 20_000 });
  await expect(page.getByText(/El total de la cuenta cambió/)).toHaveCount(0);
});

test("un cobro de una cuenta CON ABONO PREVIO cobra sólo lo que falta", async ({ page }) => {
  const { restaurant } = await fixture(page);
  await caja(page);
  await expect(search(page)).toBeVisible();

  await btn(page, /Tinto campesino/).click();
  await abrirCajon(page);
  await guardar(page);
  const order = await db.order.findFirstOrThrow({
    where: { restaurantId: restaurant.id, table: { kind: "pos" } },
  });
  // Abono de $1.100, de los cuales $100 son propina: faltan $1.800.
  await db.payment.create({
    data: {
      orderId: order.id, amountCents: 110_000, tipCents: 10_000,
      method: "cash", status: "approved",
    },
  });

  await page.reload();
  await quieto(page);
  await page.getByRole("button", { name: /\$ ?1.800/ }).locator("visible=true").first().click();
  await btn(page, /^Cobrar \$ ?1.800/).click();
  await page.waitForURL(/\/pay\//, { timeout: 20_000 });
  await expect(page.getByText(/El total de la cuenta cambió/)).toHaveCount(0);
});

test("si el precio cambia entre marcar y guardar, pide confirmar antes de cobrar", async ({ page }) => {
  const { restaurant, simple } = await fixture(page);
  await caja(page);
  await expect(search(page)).toBeVisible();

  await btn(page, /Tinto campesino/).click();
  // El dueño sube el precio justo antes del guardado.
  await db.menuItem.update({ where: { id: simple.id }, data: { priceCents: 420_000 } });
  await btn(page, /^Cobrar \$/).click();

  await expect(page.getByText(/El total de la cuenta cambió/).first()).toBeVisible({ timeout: 20_000 });
  // No se navegó: la caja sigue en la caja, y congelada.
  expect(page.url()).toContain("/operator/caja");
  await expect(btn(page, /Nuevo tiquete/)).toBeDisabled();

  await btn(page, /^Cobrar \$ ?4.200/).click();
  await page.waitForURL(/\/pay\//, { timeout: 20_000 });
  const order = await db.order.findFirstOrThrow({
    where: { restaurantId: restaurant.id, table: { kind: "pos" } },
  });
  expect(order.subtotalCents).toBe(420_000);
});

test("si otra caja le agrega un café a la cuenta, también lo pide", async ({ page }) => {
  const { restaurant, simple } = await fixture(page);
  await caja(page);
  await expect(search(page)).toBeVisible();

  await btn(page, /Tinto campesino/).click();
  await abrirCajon(page);
  await guardar(page);
  const order = await db.order.findFirstOrThrow({
    where: { restaurantId: restaurant.id, table: { kind: "pos" } },
  });
  // La otra caja le agrega otro café a la MISMA cuenta.
  await db.orderItem.create({
    data: {
      orderId: order.id, menuItemId: simple.id, qty: 1,
      nameSnapshot: "Tinto campesino", priceCentsSnapshot: 280_000,
    },
  });
  await db.order.update({
    where: { id: order.id },
    data: { subtotalCents: 560_000, totalCents: 560_000 },
  });

  // Esta caja sigue creyendo que son $2.800 y no ha escrito nada.
  await quieto(page);
  await cerrarCajon(page);
  await page.getByRole("button", { name: /\$ ?2.800/ }).locator("visible=true").first().click();
  await btn(page, /^Cobrar \$ ?2.800/).click();
  await expect(page.getByText(/El total de la cuenta cambió/).first()).toBeVisible({ timeout: 20_000 });
  expect(page.url()).toContain("/operator/caja");
});

/**
 * EL BLOQUEANTE DE LA SESIÓN CADUCADA. El envío se guarda, su respuesta
 * se pierde, y el reintento recibe un 403 sin código. Ese 403 habla del
 * reintento, no del lote: devolverlo a edición acabó cobrando dos veces.
 */
test("respuesta perdida + sesión caducada: el lote NO vuelve al carrito", async ({ page }) => {
  const { restaurant } = await fixture(page);
  await caja(page);
  await expect(search(page)).toBeVisible();

  let intento = 0;
  await page.route(/\/api\/tenant\/[^/]+\/orders$/, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    intento += 1;
    if (intento === 1) {
      // Llega al servidor y se guarda; la respuesta se pierde.
      await route.fetch();
      return route.abort("connectionreset");
    }
    if (intento === 2) {
      // El reintento automático se topa con la sesión caducada.
      return route.fulfill({
        status: 403,
        contentType: "text/html",
        body: "<html>Inicia sesión</html>",
      });
    }
    await route.continue();
  });

  await btn(page, /Tinto campesino/).click();
  await abrirCajon(page);
  await btn(page, /Guardar y seguir/).click();

  // Incierto, no rechazo: el lote sigue congelado con su token.
  await expect(btn(page, /Reintentar el envío/)).toBeVisible({ timeout: 20_000 });
  await expect(btn(page, /^Cobrar \$ ?2.800/)).toBeVisible();

  // Sesión restaurada: el cajero reintenta.
  await btn(page, /Reintentar el envío/).click();
  await expect(btn(page, /Reintentar el envío/)).toBeHidden({ timeout: 20_000 });
  await quieto(page);

  const order = await db.order.findFirstOrThrow({
    where: { restaurantId: restaurant.id, table: { kind: "pos" } },
    include: { rounds: true, items: true },
  });
  expect(order.rounds).toHaveLength(1);
  expect(order.items).toHaveLength(1);
  expect(order.subtotalCents).toBe(280_000);
});

test("…y si recarga tras reautenticar, manda el servidor: una sola ronda", async ({ page }) => {
  const { restaurant } = await fixture(page);
  await caja(page);
  await expect(search(page)).toBeVisible();

  let intento = 0;
  await page.route(/\/api\/tenant\/[^/]+\/orders$/, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    intento += 1;
    if (intento <= 2) {
      await route.fetch();
      return route.abort("connectionreset");
    }
    await route.continue();
  });

  await btn(page, /Tinto campesino/).click();
  await abrirCajon(page);
  await btn(page, /Guardar y seguir/).click();
  await expect(btn(page, /Reintentar el envío/)).toBeVisible({ timeout: 20_000 });

  // En vez de reintentar, recarga. El lote sin confirmar se descarta y
  // manda lo que haya en la base: ni lote fantasma ni ronda de más.
  await page.reload();
  await quieto(page);
  await expect(btn(page, /Reintentar el envío/)).toHaveCount(0);

  const order = await db.order.findFirstOrThrow({
    where: { restaurantId: restaurant.id, table: { kind: "pos" } },
    include: { rounds: true },
  });
  expect(order.rounds).toHaveLength(1);
  await expect(btn(page, /^Cobrar \$ ?2.800/)).toBeVisible();
});

/** La caja NO se suelta mientras el cobro se está abriendo. */
test("abriendo el cobro, la caja sigue congelada", async ({ page }) => {
  await fixture(page);
  await caja(page);
  await expect(search(page)).toBeVisible();

  // El checkout tarda en cargar: la navegación está en curso.
  await page.route(/\/t\/[^/]+\/pay\//, async (route) => {
    await new Promise((r) => setTimeout(r, 2500));
    await route.continue();
  });

  await btn(page, /Tinto campesino/).click();
  await btn(page, /^Cobrar \$/).click();
  await page.waitForTimeout(1200);

  // Sigue en la caja, y nada se puede tocar. El botón de cobrar pasa a
  // «Un momento…»: la navegación está EN CURSO, y decirlo es parte de
  // «ningún estado asentado sin salida» — mientras alguien trabaja, se
  // nota; cuando deja de trabajar, hay botón.
  expect(page.url()).toContain("/operator/caja");
  await expect(btn(page, /Tinto campesino/)).toBeDisabled();
  await expect(btn(page, /Nuevo tiquete/)).toBeDisabled();
  await expect(btn(page, /Un momento/)).toBeDisabled();
  await expect(btn(page, /^Cobrar \$/)).toHaveCount(0);
});

/**
 * EL 403 REAL DE LA SESIÓN CADUCADA. No interceptado: se borran las
 * cookies y el servidor responde con su JSON de verdad. Ese 403 sale
 * ANTES de consultar el token, así que no dice nada del envío que se
 * perdió: devolver el lote al carrito acabó cobrando dos veces.
 */
test("sesión caducada DE VERDAD en el reintento: el lote sigue incierto", async ({ page, context }) => {
  const { restaurant, relogin } = await fixture(page);
  await caja(page);
  await expect(search(page)).toBeVisible();

  let intento = 0;
  await page.route(/\/api\/tenant\/[^/]+\/orders$/, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    intento += 1;
    if (intento === 1) {
      // Llega y se guarda; la respuesta se pierde.
      await route.fetch();
      await route.abort("connectionreset");
      // Y la sesión caduca justo ahí.
      await context.clearCookies({ name: "authjs.session-token" });
      await context.clearCookies({ name: "__Secure-authjs.session-token" });
      return;
    }
    await route.continue();
  });

  await btn(page, /Tinto campesino/).click();
  await abrirCajon(page);
  await btn(page, /Guardar y seguir/).click();

  // El reintento automático se topa con el 403 REAL: incierto, no rechazo.
  await expect(btn(page, /Reintentar el envío/)).toBeVisible({ timeout: 25_000 });
  await expect(page.getByText(/Perdimos la sesión/).first()).toBeVisible();
  await expect(btn(page, /^Cobrar \$ ?2.800/)).toBeVisible();

  await relogin();
  await btn(page, /Reintentar el envío/).click();
  await expect(btn(page, /Reintentar el envío/)).toBeHidden({ timeout: 25_000 });
  await quieto(page);

  const order = await db.order.findFirstOrThrow({
    where: { restaurantId: restaurant.id, table: { kind: "pos" } },
    include: { rounds: true, items: true },
  });
  expect(order.rounds).toHaveLength(1);
  expect(order.items).toHaveLength(1);
  expect(order.subtotalCents).toBe(280_000);
});

test("apagar la caja durante el envío tampoco resuelve el lote", async ({ page }) => {
  const { restaurant } = await fixture(page);
  await caja(page);
  await expect(search(page)).toBeVisible();

  let intento = 0;
  await page.route(/\/api\/tenant\/[^/]+\/orders$/, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    intento += 1;
    if (intento === 1) {
      await route.fetch();
      await route.abort("connectionreset");
      await db.restaurant.update({
        where: { id: restaurant.id },
        data: { posEnabled: false },
      });
      return;
    }
    await route.continue();
  });

  await btn(page, /Tinto campesino/).click();
  await abrirCajon(page);
  await btn(page, /Guardar y seguir/).click();

  await expect(btn(page, /Reintentar el envío/)).toBeVisible({ timeout: 25_000 });
  await expect(page.getByText(/caja se apagó/).first()).toBeVisible();

  await db.restaurant.update({ where: { id: restaurant.id }, data: { posEnabled: true } });
  await btn(page, /Reintentar el envío/).click();
  await expect(btn(page, /Reintentar el envío/)).toBeHidden({ timeout: 25_000 });
  await quieto(page);

  const order = await db.order.findFirstOrThrow({
    where: { restaurantId: restaurant.id, table: { kind: "pos" } },
    include: { rounds: true },
  });
  expect(order.rounds).toHaveLength(1);
});

/** Una cuenta ya facturada no puede dejar la caja congelada. */
test("con factura emitida, el lote vuelve y se pasa a un tiquete nuevo", async ({ page }) => {
  const { restaurant } = await fixture(page);
  await caja(page);
  await expect(search(page)).toBeVisible();

  await btn(page, /Tinto campesino/).click();
  await abrirCajon(page);
  await guardar(page);
  const order = await db.order.findFirstOrThrow({
    where: { restaurantId: restaurant.id, table: { kind: "pos" } },
  });
  await db.simpleInvoice.create({
    data: {
      orderId: order.id, restaurantId: restaurant.id,
      invoiceNumber: 1, snapshot: {}, totalCents: 280_000,
    },
  });

  // Se le intenta agregar otro café a la cuenta ya facturada.
  await quieto(page);
  await cerrarCajon(page);
  await page.getByRole("button", { name: /\$ ?2.800/ }).locator("visible=true").first().click();
  await cerrarCajon(page);
  await btn(page, /Tinto campesino/).click();
  await abrirCajon(page);
  await btn(page, /Guardar y seguir/).click();

  await expect(page.getByText(/ya tiene factura/).first()).toBeVisible({ timeout: 20_000 });
  // La caja NO queda congelada y lo marcado se puede llevar a otra ficha.
  await expect(btn(page, /Nuevo tiquete/)).toBeEnabled();
  await btn(page, /Pasar a un tiquete nuevo/).click();
  await abrirCajon(page);
  await guardar(page);

  const cuentas = await db.order.findMany({
    where: { restaurantId: restaurant.id, table: { kind: "pos" } },
    include: { items: true },
    orderBy: { createdAt: "asc" },
  });
  expect(cuentas).toHaveLength(2);
  expect(cuentas[0].items).toHaveLength(1);
  expect(cuentas[1].items).toHaveLength(1);
});

/**
 * UN SOLO DUEÑO DEL REINTENTO. Con un `Retry-After` en curso, el botón
 * no se ofrece: pulsarlo y que además saltara el automático abrió dos
 * cuentas y registró el mismo café en las dos.
 */
test("con un reintento programado no se ofrece el botón, y abre UNA cuenta", async ({ page }) => {
  const { restaurant } = await fixture(page);
  await caja(page);
  await expect(search(page)).toBeVisible();

  let primera = true;
  await page.route(/\/api\/operator\/pos\/tickets$/, async (route) => {
    if (primera && route.request().method() === "POST") {
      primera = false;
      return route.fulfill({
        status: 429,
        contentType: "application/json",
        headers: { "retry-after": "2" },
        body: JSON.stringify({ error: "rate_limited" }),
      });
    }
    await route.continue();
  });

  await btn(page, /Tinto campesino/).click();
  await abrirCajon(page);
  await btn(page, /Guardar y seguir/).click();

  // Mientras el automático espera, el botón NO está.
  await expect(page.getByText(/Reintentando en \d+ s/).first()).toBeVisible({ timeout: 10_000 });
  await expect(btn(page, /Reintentar el envío/)).toHaveCount(0);

  // Y cuando entra, deja UNA sola cuenta con UNA ronda.
  await expect.poll(
    async () =>
      db.order.count({ where: { restaurantId: restaurant.id, table: { kind: "pos" } } }),
    { timeout: 25_000 },
  ).toBe(1);
  await page.waitForTimeout(1500);
  const cuentas = await db.order.findMany({
    where: { restaurantId: restaurant.id, table: { kind: "pos" } },
    include: { rounds: true, items: true },
  });
  expect(cuentas).toHaveLength(1);
  expect(cuentas[0].rounds).toHaveLength(1);
  expect(cuentas[0].items).toHaveLength(1);
});

/**
 * NINGÚN ESTADO ASENTADO SIN SALIDA. Dos 429 seguidos: el primero
 * programa el reintento automático, el segundo llega cuando ya se gastó.
 * Antes ese segundo también anunciaba una espera —con nadie detrás— y
 * la ficha quedaba «esperando» para siempre: sin botón, sin recarga y
 * con la caja entera congelada, o sea sin forma de seguir cobrando.
 */
test("dos 429 seguidos dejan al cajero una salida, y al reintentar abre UNA cuenta", async ({
  page,
}) => {
  const { restaurant } = await fixture(page);
  await caja(page);
  await expect(search(page)).toBeVisible();

  let rechazos = 0;
  await page.route(/\/api\/operator\/pos\/tickets$/, async (route) => {
    if (rechazos < 2 && route.request().method() === "POST") {
      rechazos += 1;
      return route.fulfill({
        status: 429,
        contentType: "application/json",
        headers: { "retry-after": "2" },
        body: JSON.stringify({ error: "rate_limited" }),
      });
    }
    await route.continue();
  });

  await btn(page, /Tinto campesino/).click();
  await abrirCajon(page);
  await btn(page, /Guardar y seguir/).click();

  // Mientras el automático espera, con los segundos que faltan.
  await expect(page.getByText(/Reintentando en \d+ s/).first()).toBeVisible({ timeout: 10_000 });

  // Gastado el automático, el segundo 429 NO puede anunciar otra espera:
  // el cajero recupera las dos salidas.
  await expect(btn(page, /Reintentar el envío/)).toBeVisible({ timeout: 20_000 });
  await expect(btn(page, /Recargar la caja/)).toBeVisible();
  await expect(page.getByText(/Reintentando en \d+ s/)).toHaveCount(0);
  expect(rechazos).toBe(2);

  // Y el lote sigue entero: al reintentar a mano abre UNA cuenta.
  await btn(page, /Reintentar el envío/).click();
  await expect.poll(
    async () =>
      db.order.count({ where: { restaurantId: restaurant.id, table: { kind: "pos" } } }),
    { timeout: 25_000 },
  ).toBe(1);
  await page.waitForTimeout(1500);
  const cuentas = await db.order.findMany({
    where: { restaurantId: restaurant.id, table: { kind: "pos" } },
    include: { rounds: true, items: true },
  });
  expect(cuentas).toHaveLength(1);
  expect(cuentas[0].rounds).toHaveLength(1);
  expect(cuentas[0].items).toHaveLength(1);
});

/**
 * UN RECHAZO MUTABLE EN UN REINTENTO NO RESUELVE. El plato se agotó
 * mientras el primer envío seguía en el aire: el servidor no puede
 * prometer que ese envío no vaya a confirmar, así que el lote espera.
 */
test("un plato agotado en el reintento deja el lote esperando, no en el carrito", async ({ page }) => {
  const { restaurant, simple } = await fixture(page);
  await caja(page);
  await expect(search(page)).toBeVisible();

  let intento = 0;
  await page.route(/\/api\/tenant\/[^/]+\/orders$/, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    intento += 1;
    if (intento === 1) {
      // El envío se corta SIN llegar al servidor: el cajero no puede
      // saberlo, y el plato se agota justo después.
      await route.abort("connectionreset");
      await db.menuItem.update({ where: { id: simple.id }, data: { available: false } });
      return;
    }
    await route.continue();
  });

  await btn(page, /Tinto campesino/).click();
  await abrirCajon(page);
  await btn(page, /Guardar y seguir/).click();

  // El reintento recibe «agotado», que es un rechazo MUTABLE: dice el
  // motivo, pero NO resuelve el lote — el primer envío pudo confirmar.
  await expect(page.getByText(/Un producto ya no está/).first()).toBeVisible({ timeout: 25_000 });
  await expect(btn(page, /Reintentar el envío/)).toBeVisible();
  await expect(btn(page, /Recargar la caja/)).toBeVisible();
  await expect(btn(page, /^Cobrar \$ ?2.800/)).toBeVisible();
  // El lote NO volvió al carrito: sigue congelado.
  await expect(btn(page, /Nuevo tiquete/)).toBeDisabled();

  // Repuesto el plato, el reintento confirma UNA ronda.
  await db.menuItem.update({ where: { id: simple.id }, data: { available: true } });
  await btn(page, /Reintentar el envío/).click();
  await expect.poll(
    () => db.round.count({ where: { order: { restaurantId: restaurant.id } } }),
    { timeout: 25_000 },
  ).toBe(1);
  await quieto(page);

  const order = await db.order.findFirstOrThrow({
    where: { restaurantId: restaurant.id, table: { kind: "pos" } },
    include: { rounds: true, items: true },
  });
  expect(order.rounds).toHaveLength(1);
  expect(order.items).toHaveLength(1);
});

/**
 * DOS PESTAÑAS DE LA MISMA CAJA. B renombra; A, que no estaba
 * escribiendo, recibe el refresco y al guardar le devolvía a la base el
 * nombre viejo.
 */
test("la caja que no estaba escribiendo no revive el nombre viejo", async ({ page, context }) => {
  const { restaurant } = await fixture(page);
  await caja(page);

  await btn(page, /Tinto campesino/).click();
  await abrirCajon(page);
  await nameField(page).fill("Laura");
  await guardar(page);
  const order = await db.order.findFirstOrThrow({
    where: { restaurantId: restaurant.id, table: { kind: "pos" } },
  });

  // La otra pestaña renombra el tiquete.
  const otra = await context.newPage();
  await otra.goto("/operator/caja");
  await otra.getByRole("button", { name: /Laura/ }).locator("visible=true").first().click();
  await abrirCajon(otra);
  await nameField(otra).fill("Camila");
  await otra.locator("[data-pos-dock] button").locator("visible=true").first().click();
  await btn(otra, /Tinto campesino/).click();
  await abrirCajon(otra);
  await guardar(otra);
  expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).customerName).toBe("Camila");

  // La primera NO recarga: sigue con su estado en memoria. Guarda OTRO
  // tiquete, que es lo que dispara el refresco de la pantalla, y ahí
  // recibe el nombre nuevo del servidor sin haber tocado el campo.
  await quieto(page);
  await cerrarCajon(page);
  await btn(page, /Nuevo tiquete/).click();
  await btn(page, /Tinto campesino/).click();
  await expect(btn(page, /^Cobrar \$/)).toBeEnabled();
  await guardar(page);

  // Y ahora vuelve al tiquete de antes y le agrega algo, sin tocar el
  // nombre. Antes, al guardar, le devolvía «Laura» a la base.
  await quieto(page);
  await cerrarCajon(page);
  await page.getByRole("button", { name: /Camila|Laura/ }).locator("visible=true").first().click();
  await cerrarCajon(page);
  await btn(page, /Tinto campesino/).click();
  await expect(btn(page, /^Cobrar \$/)).toBeEnabled();
  await quieto(page);
  await abrirCajon(page);
  await expect(btn(page, /Guardar y seguir/)).toBeEnabled();
  await btn(page, /Guardar y seguir/).click();
  await page.waitForTimeout(2000);

  expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).customerName).toBe("Camila");
  await otra.close();
});

/**
 * EL RECOLECTOR SE LLEVÓ EL TIQUETE. El cajero tiene en pantalla uno que
 * quedó vacío en el servidor (su apertura se perdió) y que otra apertura
 * recogió media hora después. Al guardar, el aviso tiene que ser claro y
 * no puede perderse lo que lleva marcado.
 */
test("si el tiquete ya no está, se avisa y no se pierde lo marcado", async ({ page }) => {
  const { restaurant } = await fixture(page);
  await caja(page);
  await expect(search(page)).toBeVisible();

  await btn(page, /Tinto campesino/).click();
  await abrirCajon(page);
  await nameField(page).fill("Laura");
  await guardar(page);

  const order = await db.order.findFirstOrThrow({
    where: { restaurantId: restaurant.id, table: { kind: "pos" } },
  });
  // Lo que haría el recolector con un residuo de media hora.
  await db.order.update({ where: { id: order.id }, data: { status: "cancelled" } });

  await quieto(page);
  await cerrarCajon(page);
  await page.getByRole("button", { name: /Laura/ }).locator("visible=true").first().click();
  await cerrarCajon(page);
  await btn(page, /Capuchino/).click();
  const hoja = page.locator('[role="dialog"]').locator("visible=true");
  await hoja.getByRole("radio", { name: /Mediano/ }).locator("visible=true").click();
  await hoja.getByRole("button", { name: /^Agregar ·/ }).locator("visible=true").click();
  await abrirCajon(page);
  await btn(page, /Guardar y seguir/).click();

  // El aviso, y el capuchino sigue en el tiquete.
  await expect(page.getByText(/ya no está abierto/).first()).toBeVisible();
  await expect(btn(page, /^Cobrar \$/)).toBeEnabled();

  // Volver a guardar abre un tiquete NUEVO con lo que llevaba marcado.
  await guardar(page);
  const abiertas = await db.order.findMany({
    where: { restaurantId: restaurant.id, table: { kind: "pos" }, status: "open" },
    include: { items: true },
  });
  expect(abiertas).toHaveLength(1);
  expect(abiertas[0].id).not.toBe(order.id);
  expect(abiertas[0].items.map((i) => i.nameSnapshot)).toEqual(["Capuchino"]);
  expect(abiertas[0].customerName).toBe("Laura");
});

test("borrar el nombre lo borra también en la cuenta", async ({ page }) => {
  const { restaurant } = await fixture(page);
  await caja(page);

  await btn(page, /Tinto campesino/).click();
  await abrirCajon(page);
  await nameField(page).fill("Laura");
  await guardar(page);

  const order = await db.order.findFirstOrThrow({
    where: { restaurantId: restaurant.id, table: { kind: "pos" } },
  });
  expect(order.customerName).toBe("Laura");

  // Se retoma, se borra el nombre y se guarda: antes el PATCH no se
  // mandaba y la cuenta se quedaba llamando «Laura» a otra persona.
  await page.getByRole("button", { name: /Laura/ }).locator("visible=true").first().click();
  await abrirCajon(page);
  await nameField(page).fill("");
  await btn(page, /Guardar y seguir/).click();
  await page.waitForTimeout(1200);

  const despues = await db.order.findUniqueOrThrow({ where: { id: order.id } });
  expect(despues.customerName).toBeNull();
});

test("un dígito en la nota no cambia el precio del plato", async ({ page }) => {
  const { restaurant } = await fixture(page);
  await caja(page);

  await btn(page, /Capuchino/).click();
  const hoja = page.locator('[role="dialog"]').locator("visible=true");
  await expect(hoja).toBeVisible();
  // Mediano elegido a mano; «Grande» cuesta $1.400 más.
  await hoja.getByRole("radio", { name: /Mediano/ }).locator("visible=true").click();
  const agregar = hoja.getByRole("button", { name: /^Agregar ·/ }).locator("visible=true");
  const antes = await agregar.innerText();

  const nota = hoja.getByRole("textbox").locator("visible=true");
  await nota.fill("");
  await nota.type("2 sin azúcar");

  // La nota quedó como se escribió y el precio no se movió.
  await expect(nota).toHaveValue("2 sin azúcar");
  expect(await agregar.innerText()).toBe(antes);
  await expect(hoja.getByRole("radio", { name: /Grande/ })).toHaveAttribute("aria-checked", "false");

  // Y Enter desde la nota tampoco agrega el plato a la fuerza.
  await nota.press("Enter");
  await expect(hoja).toBeVisible();

  await agregar.click();
  await abrirCajon(page);
  await guardar(page);

  const item = await db.orderItem.findFirstOrThrow({
    where: { order: { restaurantId: restaurant.id, table: { kind: "pos" } } },
  });
  expect(item.notes).toContain("2 sin azúcar");
  // 720.000 = el capuchino mediano, sin el recargo del grande.
  expect(item.priceCentsSnapshot).toBe(720_000);
});

test("sin nombre se cobra igual: el tiquete cae a su código corto", async ({ page }) => {
  const { restaurant } = await fixture(page);
  await caja(page);

  await btn(page, /Tinto campesino/).click();
  // Sin escribir nada en el nombre.
  await guardar(page);

  const order = await db.order.findFirstOrThrow({
    where: { restaurantId: restaurant.id, table: { kind: "pos" } },
  });
  expect(order.customerName).toBeNull();
});

test("«Cobrar» lleva al checkout del personal de siempre", async ({ page }) => {
  const { restaurant } = await fixture(page);
  await caja(page);

  await btn(page, /Tinto campesino/).click();
  await abrirCajon(page);
  await nameField(page).fill("Laura");
  const enviado = page.waitForResponse(
    (r) => /\/api\/tenant\/[^/]+\/orders$/.test(r.url()) && r.request().method() === "POST",
    { timeout: 30_000 },
  );
  await btn(page, /^Cobrar \$/).click();
  expect((await enviado).ok()).toBe(true);

  const order = await db.order.findFirstOrThrow({
    where: { restaurantId: restaurant.id, table: { kind: "pos" } },
  });
  await page.waitForURL(new RegExp(`/pay/${order.id}\\?op=1`), { timeout: 30_000 });
  // La pantalla de cobro es la misma que la de cualquier cuenta.
  await expect(page.getByText(/Laura|Cobrar/).first()).toBeVisible();
});

/**
 * LA VUELTA DEL CAJERO. Un tiquete de mostrador no vive en Mesas —su
 * fila está oculta y esa pantalla ni la lista—, así que el cobro vuelve
 * a LA CAJA. Y no hace falta condicionarlo al resultado del pago: el
 * tiquete en blanco lo decide la caja al reconciliar con el servidor.
 * Acá se comprueban los desenlaces, con la cuenta en el estado en que la
 * deja cada uno.
 */

/** Arma un tiquete con un tinto y toca Cobrar: devuelve su cuenta. */
async function cobrarEnCaja(page: Page, restaurantId: string) {
  await caja(page);
  await expect(search(page)).toBeVisible();
  await btn(page, /Tinto campesino/).click();
  const enviado = page.waitForResponse(
    (r) => /\/api\/tenant\/[^/]+\/orders$/.test(r.url()) && r.request().method() === "POST",
    { timeout: 30_000 },
  );
  await btn(page, /^Cobrar \$/).click();
  expect((await enviado).ok()).toBe(true);
  const order = await db.order.findFirstOrThrow({
    where: { restaurantId, table: { kind: "pos" } },
  });
  // Esperar a que el checkout HAYA abierto: volver a la caja mientras la
  // navegación sigue en curso la interrumpe y el `goto` falla.
  await page.waitForURL(new RegExp(`/pay/${order.id}\\?op=1`), { timeout: 30_000 });
  return order;
}

test("el cobro de un tiquete de caja vuelve A LA CAJA, no a Mesas", async ({ page }) => {
  const { restaurant } = await fixture(page);
  const order = await cobrarEnCaja(page, restaurant.id);
  await page.waitForURL(new RegExp(`/pay/${order.id}\\?op=1`), { timeout: 30_000 });

  // El checkout es el de siempre, y su vuelta es la caja: ninguna de las
  // salidas de esta pantalla manda a Mesas ni al Salón.
  const hrefs = await page.locator("a[href^='/operator/']").evaluateAll((as) =>
    as.map((a) => a.getAttribute("href")),
  );
  expect(hrefs).toContain(`/operator/caja?de=${order.id}`);
  expect(hrefs).not.toContain("/operator/tables");
  expect(hrefs).not.toContain("/operator/serve");
  // Y el rótulo dice lo mismo que hace el enlace.
  await expect(page.getByRole("link", { name: /Volver a la caja/i })).toBeVisible();
});

test("cobrada del todo: la caja vuelve a arrancar en blanco", async ({ page }) => {
  const { restaurant } = await fixture(page);
  const order = await cobrarEnCaja(page, restaurant.id);

  // La cuenta queda saldada, como la deja el cobro completo.
  await db.payment.create({
    data: {
      orderId: order.id,
      method: "cash",
      status: "approved",
      amountCents: 280_000,
      settledAt: new Date(),
    },
  });
  await db.order.update({
    where: { id: order.id },
    data: { status: "paid", paidAt: new Date() },
  });

  await page.goto(`/t/${restaurant.slug}/pay/${order.id}/done?op=1`);
  const back = page.getByRole("link", { name: "Volver a la caja" });
  await expect(back).toHaveAttribute("href", `/operator/caja?de=${order.id}`);
  await back.click();
  await expect(search(page)).toBeVisible();
  await quieto(page);
  await expect(btn(page, /^Cobrar \$/)).toBeDisabled();
  await abrirCajon(page);
  // El tiquete está vacío: ni líneas guardadas ni nada que descartar.
  // Entre lo VISIBLE: el rótulo vive dos veces (la barra plegada y el
  // detalle), y en escritorio la primera copia es la que está oculta.
  await expect(
    page.getByText("Marca los productos del cliente.").locator("visible=true").first(),
  ).toBeVisible();
});

test("con abono parcial: la ficha sigue en la tira y cobra lo que falta", async ({ page }) => {
  const { restaurant } = await fixture(page);
  const order = await cobrarEnCaja(page, restaurant.id);

  await db.payment.create({
    data: {
      orderId: order.id,
      method: "cash",
      status: "approved",
      amountCents: 100_000,
      settledAt: new Date(),
    },
  });

  await page.getByRole("link", { name: /Volver a la caja/i }).click();
  await expect(search(page)).toBeVisible();
  await quieto(page);
  await abrirCajon(page);
  await expect(btn(page, /^Cobrar \$ ?1.800/)).toBeEnabled();
});

test("rechazado: la cuenta sigue entera y cobrable por su total", async ({ page }) => {
  const { restaurant } = await fixture(page);
  const order = await cobrarEnCaja(page, restaurant.id);

  // Un intento rechazado no toca la cuenta.
  await db.payment.create({
    data: { orderId: order.id, method: "cash", status: "declined", amountCents: 280_000 },
  });

  await page.getByRole("link", { name: /Volver a la caja/i }).click();
  await expect(search(page)).toBeVisible();
  await quieto(page);
  await abrirCajon(page);
  await expect(btn(page, /^Cobrar \$ ?2.800/)).toBeEnabled();
});

test("cancelada: el tiquete desaparece de la tira", async ({ page }) => {
  const { restaurant } = await fixture(page);
  const order = await cobrarEnCaja(page, restaurant.id);
  await db.order.update({ where: { id: order.id }, data: { status: "cancelled" } });

  await caja(page);
  await expect(search(page)).toBeVisible();
  await quieto(page);
  await expect(btn(page, /^Cobrar \$/)).toBeDisabled();
  await abrirCajon(page);
  // Entre lo VISIBLE: el rótulo vive dos veces (la barra plegada y el
  // detalle), y en escritorio la primera copia es la que está oculta.
  await expect(
    page.getByText("Marca los productos del cliente.").locator("visible=true").first(),
  ).toBeVisible();
});

/**
 * SOLICITUD PENDIENTE. El datáfono pedido y sin enviar deja la cuenta en
 * `paying`: el servidor ya rebota una línea nueva (`order_closed`) y el
 * descarte (`ticket_not_empty`). Lo que faltaba era DECIRLO, en vez de
 * dejar al cajero marcar platos que se iban a perder.
 */
test("solicitud de datáfono pendiente: la ficha lo dice y no admite más", async ({ page }) => {
  const { restaurant } = await fixture(page);
  const order = await cobrarEnCaja(page, restaurant.id);

  await db.payment.create({
    data: {
      orderId: order.id,
      method: "kushki_card_terminal",
      status: "pending",
      amountCents: 308_000,
      tipCents: 28_000,
    },
  });
  await db.order.update({ where: { id: order.id }, data: { status: "paying" } });

  await page.getByRole("link", { name: /Volver a la caja/i }).click();
  await expect(search(page)).toBeVisible();
  await quieto(page);
  await abrirCajon(page);

  // Lo dice, con el importe. Ojo con el espacio del importe: `getByText`
  // con una expresión regular NO normaliza el espacio duro que mete el
  // formateador de moneda, así que va `\s*` y no un espacio literal.
  await expect(
    page.getByText(/cobro con datáfono en curso por \$\s*3,080/).locator("visible=true").first(),
  ).toBeVisible();
  // No se edita ni se descarta; cobrar sigue abierto, que es donde se
  // cancela la solicitud.
  await expect(btn(page, /Guardar y seguir/)).toBeDisabled();
  await expect(btn(page, /Descartar/)).toBeDisabled();
  await expect(btn(page, /^Cobrar \$/)).toBeEnabled();

  // Y marcar un producto no entra en esa ficha.
  await cerrarCajon(page);
  await btn(page, /Tinto campesino/).click();
  await abrirCajon(page);
  await expect(btn(page, /^Cobrar \$ ?2.800/)).toBeVisible();
});

test("con la caja apagada la pantalla no existe", async ({ page }) => {
  const { restaurant } = await fixture(page);
  await db.restaurant.update({ where: { id: restaurant.id }, data: { posEnabled: false } });

  const res = await page.goto("/operator/caja");
  // En producción es un 404 seco; el servidor de desarrollo sirve su
  // propia pantalla de «no encontrado» con 200. Lo que importa en los
  // dos casos es que la caja NO esté.
  expect(res?.status() === 404 || (await search(page).count()) === 0).toBe(true);
  await expect(page.getByLabel("Buscar un producto")).toHaveCount(0);

  // Y la ruta tampoco abre tiquetes.
  const api = await page.request.post("/api/operator/pos/tickets", { data: {} });
  expect(api.status()).toBe(404);
  expect(await db.table.count({ where: { restaurantId: restaurant.id, kind: "pos" } })).toBe(0);
});

/**
 * El datáfono Sunmi P3: 360×640, el ancho más estrecho que soportamos.
 * Con fila de gente el cajero pasa el rato ELIGIENDO productos, así que
 * el tiquete arranca plegado y la rejilla se queda con la pantalla.
 */
test.describe("en el datáfono (360×640)", () => {
  test.use({ viewport: { width: 360, height: 640 } });

  test("plegado, se ven dos filas enteras de productos y el buscador", async ({ page }) => {
    await fixture(page);
    await caja(page);
    await expect(search(page)).toBeVisible();

    await btn(page, /Tinto campesino/).click();
    // Se mide con la pantalla QUIETA: durante un `router.refresh()` el
    // árbol viejo y el nuevo conviven y habría dos cajones que medir.
    await expect.poll(() => page.locator("[data-pos-dock]").count()).toBe(1);
    await expect(page.locator("[data-pos-dock]")).toBeVisible();

    const medidas = await page.evaluate(() => {
      const dock = document.querySelector("[data-pos-dock]")!.getBoundingClientRect();
      const grid = document.querySelector("[data-pos-grid]")!;
      const scroller = grid.parentElement!.getBoundingClientRect();
      const arriba = scroller.top;
      const abajo = Math.min(scroller.bottom, dock.top);
      const enteras = [...grid.children]
        .map((c) => c.getBoundingClientRect())
        .filter((r) => r.top >= arriba - 1 && r.bottom <= abajo + 1);
      const buscador = document
        .querySelector('[data-pos-grid]')!
        .closest("section")!
        .querySelector('input[type="search"]')!
        .getBoundingClientRect();
      return {
        filas: new Set(enteras.map((r) => Math.round(r.top))).size,
        altoDock: Math.round(dock.height),
        buscadorVisible: buscador.top >= 0 && buscador.bottom <= window.innerHeight,
      };
    });
    expect(medidas.filas).toBeGreaterThanOrEqual(2);
    // El tiquete plegado no puede comerse la pantalla.
    expect(medidas.altoDock).toBeLessThan(640 * 0.3);
    expect(medidas.buscadorVisible).toBe(true);

    // El nombre vive dentro del cajón: plegado no se ve, desplegado sí.
    await expect(page.locator("#pos-customer-name")).toBeHidden();
    await page.locator("[data-pos-dock] button").first().click();
    await expect(page.locator("#pos-customer-name")).toBeVisible();
    await expect(btn(page, /Guardar y seguir/)).toBeVisible();
  });
});

async function clienteConCafe(page: Page, f: Awaited<ReturnType<typeof fixture>>, customerName: string) {
  const opened = await page.request.post("/api/operator/pos/tickets", { data: { customerName } });
  expect(opened.ok(), await opened.text()).toBe(true);
  const { orderId, tableId } = await opened.json();
  const round = await page.request.post(`/api/tenant/${f.restaurant.slug}/orders`, {
    data: { tableId, orderId, roundToken: randomUUID(), items: [{ menuItemId: f.simple.id, qty: 1 }] },
  });
  expect(round.ok(), await round.text()).toBe(true);
  return orderId as string;
}

test("Nuevo tiquete reutiliza la ficha en blanco incluso al volver desde otra cuenta", async ({ page }) => {
  const f = await fixture(page);
  await clienteConCafe(page, f, "Bernardo");
  await caja(page);
  const blank = btn(page, /^Tiquete nuevo/);
  await expect(blank).toHaveAttribute("aria-current", "true");
  await btn(page, /Nuevo tiquete$/).click();
  await expect(blank).toHaveCount(1);
  await btn(page, /^Bernardo/).click();
  await btn(page, /Nuevo tiquete$/).click();
  await expect(blank).toHaveCount(1);
  await expect(blank).toHaveAttribute("aria-current", "true");
  await expect(btn(page, /^Bernardo/)).toBeVisible();
});

for (const partial of [false, true]) {
  test(`dos clientes: volver tras ${partial ? "abonar" : "saldar"} a Alicia`, async ({ page }, info) => {
    const mobile = info.project.name === "mobile";
    await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 });
    const f = await fixture(page);
    await db.restaurant.update({ where: { id: f.restaurant.id }, data: {
      enabledPaymentMethods: ["cash"], shiftPolicy: "global", posTipSuggested: false,
    } });
    await db.shift.create({ data: { restaurantId: f.restaurant.id, openedById: f.user.id, openingCashCents: 0 } });
    const bernardo = await clienteConCafe(page, f, "Bernardo");
    const alicia = await clienteConCafe(page, f, "Alicia");
    // Next puede precargar el enlace antes del clic. Observamos también esa petición.
    const returnRequests: Request[] = [];
    if (partial) page.on("request", request => {
      const url = new URL(request.url());
      if (url.pathname === "/operator/caja" && url.searchParams.get("de") === alicia) returnRequests.push(request);
    });
    await caja(page);
    await btn(page, /^Alicia/).click();
    await btn(page, /^Cobrar \$/).click();
    if (partial) {
      await page.getByRole("button", { name: /^Combinar medios/ }).click();
      await page.getByLabel("Importe de este pago", { exact: true }).fill("1000");
    }
    await btn(page, /^Recibir en efectivo/).click();
    const posting = page.waitForResponse(r => r.url().endsWith("/pay") && r.request().method() === "POST");
    await btn(page, /^Confirmar cobro/).click();
    const response = await posting;
    expect(response.ok(), await response.text()).toBe(true);
    expect((await response.json()).paid).toBe(!partial);
    if (!partial) await expect(page).toHaveURL(/\/done\?/);
    const back = page.locator('a[href^="/operator/caja"]').first();
    const backLabel = await back.innerText();
    const backHref = await back.getAttribute("href");
    await back.click();
    await expect(page).toHaveURL(`${application.origin}/operator/caja`);
    const active = page.locator('button[aria-current="true"]:visible').filter({ hasText: /\$/ }).first();
    await expect(active, `vuelta desde ${backHref}`).toContainText(partial ? "Alicia" : "Tiquete nuevo");
    expect(backLabel.toLowerCase()).toContain("volver a la caja");
    expect(backHref).toBe(`/operator/caja?de=${alicia}`);
    if (partial) {
      const referers = await Promise.all(returnRequests.map(request => request.headerValue("referer")));
      expect(referers.map(value => value && new URL(value).pathname)).toContain(`/t/${f.restaurant.slug}/pay/${alicia}`);
    }
    await expect(btn(page, /^Bernardo/)).toBeVisible();
    await expect(btn(page, /^Cobrar \$/)).toHaveText(partial ? /1,800/ : /\$\s*0/);
    const capture = info.outputPath(`caja-${partial ? "abono" : "saldo"}-${mobile ? "390x844" : "1440x900"}.png`);
    await page.screenshot({ path: capture, scale: "css" });
    if (partial) await btn(page, /Nuevo tiquete/).click();
    await btn(page, /Tinto campesino/).click();
    await guardar(page);
    expect(await db.orderItem.count({ where: { orderId: bernardo } })).toBe(1);
    expect(await db.orderItem.count({ where: { orderId: alicia } })).toBe(1);
    expect(await db.orderItem.count({ where: { order: { restaurantId: f.restaurant.id } } })).toBe(3);

    await btn(page, /^Bernardo/).click();
    await page.reload();
    await expect(active).toContainText("Bernardo");
    await page.goto("/operator/settings");
    await page.goBack();
    await expect(active).toContainText("Bernardo");
    await expect(page).toHaveURL(`${application.origin}/operator/caja`);
  });
}

test("liberar un total tardío tras salir a Configuración conserva la navegación", async ({ page }) => {
  const f = await fixture(page);
  const orderId = await clienteConCafe(page, f, "Alicia");
  await caja(page);
  await btn(page, /^Alicia/).click();
  // Retenemos la resolución de fetch tras recibir el total real. El navegador
  // no puede cancelar la barrera al desmontarse, como en una respuesta tardía.
  await page.evaluate(() => {
    const fetchNow = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const response = await fetchNow(...args);
      if (response.url.includes("/api/operator/pos/tickets?orderId=")) {
        await new Promise<void>(resolve => {
          window.addEventListener("entregar-total", () => resolve(), { once: true });
          document.documentElement.dataset.totalRetenido = "yes";
        });
      }
      return response;
    };
  });
  await btn(page, /^Cobrar \$/).click();
  await expect(page.locator("html")).toHaveAttribute("data-total-retenido", "yes");
  const menu = page.getByRole("button", { name: "Abrir menú" });
  if (await menu.isVisible()) await menu.click();
  await page.locator('a[href="/operator/settings"]:visible').first().click();
  await expect(page.locator("[data-pos-dock]")).toHaveCount(0);
  await expect(page).toHaveURL(/\/operator\/settings$/);
  await expect(page.locator("html")).toHaveAttribute("data-total-retenido", "yes");
  await page.waitForTimeout(800);
  await page.evaluate(() => window.dispatchEvent(new Event("entregar-total")));
  // Da tiempo a que el router pinte una navegación tardía.
  await page.waitForTimeout(1000);
  await expect(page).toHaveURL(/\/operator\/settings$/);
  expect(await db.payment.count({ where: { orderId } })).toBe(0);
  await caja(page);
  await expect(btn(page, /^Alicia/)).toBeEnabled();
});

test("Retry-After de tres segundos empieza en tres aunque la caja lleve abierta un minuto", async ({ page }) => {
  await fixture(page);
  await page.clock.install({ time: new Date("2026-12-01T12:00:00Z") });
  await caja(page);
  await expect(search(page)).toBeVisible();
  await page.clock.runFor(60_000);
  await page.route("**/api/operator/pos/tickets", route => route.fulfill({
    status: 429, contentType: "application/json", headers: { "retry-after": "3" },
    body: JSON.stringify({ error: "rate_limited" }),
  }));
  await btn(page, /Tinto campesino/).click();
  await btn(page, /^Cobrar \$/).click();
  const alert = page.getByRole("alert").filter({ hasText: /Reintentando en/ });
  await expect(alert).toHaveText("Reintentando en 3 s…");
  await page.clock.runFor(1000);
  await expect(alert).toHaveText("Reintentando en 2 s…");
});

test("la entrada en caja ignora selectores ajenos, no POS, repetidos e inexistentes", async ({ page }) => {
  const f = await fixture(page);
  const local = await clienteConCafe(page, f, "Bernardo");
  const mesa = await db.order.create({ data: {
    restaurantId: f.restaurant.id, tableId: f.salonTable.id, shortCode: randomUUID(),
    subtotalCents: 0, totalCents: 0,
  } });
  const other = await db.restaurant.create({ data: { name: "Otra caja", slug: randomUUID(), posEnabled: true } });
  tenants.add(other.id);
  const foreignTable = await db.table.create({ data: {
    restaurantId: other.id, kind: "pos", number: -1, qrToken: randomUUID(),
  } });
  const foreign = await db.order.create({ data: {
    restaurantId: other.id, tableId: foreignTable.id, customerName: "Cliente ajeno", shortCode: randomUUID(),
    subtotalCents: 0, totalCents: 0,
  } });
  for (const query of ["", `?de=${local}`, `?de=${foreign.id}`, `?de=${mesa.id}`, "?de=desconocido", `?de=${local}&de=${local}`]) {
    await page.goto(`/operator/caja${query}`);
    await expect(page.locator('button[aria-current="true"]:visible').filter({ hasText: /\$/ }).first()).toContainText("Tiquete nuevo");
    await expect(btn(page, /^Bernardo/)).toBeVisible();
    await expect(page.getByText("Cliente ajeno")).toHaveCount(0);
    await expect(page).toHaveURL(`${application.origin}/operator/caja`);
  }
});
