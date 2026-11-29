import { test, expect, type Locator, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";

/**
 * Volver de un lead al pipeline y volver a entrar (reporte del dueño, 2026-11-29):
 *  1. el listado debe reaparecer YA en su posición (sin viajar hasta ella), y
 *  2. la ficha no puede mostrar datos viejos — ni tras una edición propia, ni
 *     tras un cambio hecho fuera de la pestaña (otro comercial, el MCP del CRM).
 */
const application = new URL(process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3411");
const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
test.skip(!["localhost", "127.0.0.1"].includes(application.hostname)
  || !["localhost", "127.0.0.1"].includes(database.hostname)
  || !/^\/mesapay_.*validation$/.test(database.pathname), "CRM return tests require isolated local services");
test.setTimeout(120_000);
test.use({ actionTimeout: 15_000, navigationTimeout: 60_000 });

const db = new PrismaClient();
const owners = new Set<string>();
/** Cuántos de los 60 leads del fixture son de origen "manual". */
const MANUAL_LEADS = 40;

async function fixture(page: Page) {
  const browserErrors: string[] = [];
  page.on("pageerror", error => {
    if (!error.message.endsWith("/api/version due to access control checks.")) browserErrors.push(error.message);
  });
  const uid = randomUUID();
  const headers = { "x-real-ip": `127.4.${parseInt(uid.slice(0, 2), 16)}.${parseInt(uid.slice(2, 4), 16)}` };
  await page.setExtraHTTPHeaders(headers);
  const user = await db.user.create({ data: {
    email: `crm-return-${uid}@example.test`, role: "platform_admin",
    name: "Comercial de prueba", passwordHash: await bcrypt.hash(uid, 4),
  } });
  owners.add(user.id);
  // 60 leads en la misma etapa: el listado móvil y la columna del kanban de
  // escritorio quedan los dos más altos que la ventana. Los 40 primeros son de
  // origen "manual" y los 20 últimos "import" (#665), para poder filtrar y que
  // el filtro siga dejando lista de sobra para hacer scroll.
  await db.crmLead.createMany({ data: Array.from({ length: 60 }, (_, i) => ({
    name: `Lead de prueba ${String(i + 1).padStart(2, "0")}`,
    countryCode: "CO", stage: "nuevo" as const,
    ...(i < MANUAL_LEADS
      ? { createdVia: "manual" as const, dataSource: "web_research" as const }
      : { createdVia: "import" as const, dataSource: "other" as const }),
    assignedToUserId: user.id, createdByUserId: user.id,
    lastActivityAt: new Date(Date.UTC(2026, 10, 29, 12, 0) - i * 60_000),
  })) });
  const leads = await db.crmLead.findMany({
    where: { assignedToUserId: user.id },
    orderBy: [{ lastActivityAt: "desc" }], select: { id: true, name: true },
  });
  await db.crmContact.createMany({ data: leads.map((lead, i) => ({
    leadId: lead.id, name: `Contacto ${i + 1}`, role: "Dueño", isPrimary: true,
    // Con teléfono: la tarjeta del listado pinta el botón «Llamar» con
    // `tel:<número>`, que es por donde se comprueba que llega la edición.
    phone: "+573001112233",
  })) });

  await page.route(/^https?:\/\//, route =>
    ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  await page.context().addCookies([{ name: "MESAPAY_LOCALE", value: "es", domain: application.hostname, path: "/" }]);
  const csrf = await (await page.request.get("/api/auth/csrf")).json();
  const login = await page.request.post("/api/auth/callback/credentials", {
    headers: { ...headers, "X-Auth-Return-Redirect": "1" },
    form: { csrfToken: csrf.csrfToken, email: user.email, password: uid, callbackUrl: `${application.origin}/comercial/crm` },
  });
  expect(login.ok()).toBe(true);
  await page.goto("/comercial/crm");
  await expect(page.locator("#crm-pipeline")).toBeVisible();
  await expect(leadLink(page, leads[25].id)).toBeVisible();
  return { user, leads, browserErrors };
}

/** El listado móvil y el kanban de escritorio pintan los dos cada lead; sólo
 *  uno es visible según el ancho. */
const leadLink = (page: Page, id: string) =>
  page.locator(`a[href="/comercial/crm/${id}"]`).filter({ visible: true }).first();
/** La ficha pinta cada sección dos veces (columna móvil y columna de
 *  escritorio) y sólo una es visible según el ancho. */
const onScreen = (locator: Locator) => locator.filter({ visible: true }).first();
const scroller = (page: Page) => page.locator("main#crm-content");
/** El «Volver al pipeline» de la ficha. Ojo: el nav de escritorio del layout
 *  tiene otro enlace al pipeline (un push normal) dentro del mismo scroller. */
const returnToList = (page: Page) =>
  onScreen(page.getByRole("link", { name: "Volver al pipeline" }));
const offset = (page: Page) => scroller(page).evaluate(element => element.scrollTop);

/** Muestrea el scroll del panel en cada frame y devuelve el primero ya pintado
 *  CON el listado montado: así se mide el primer fotograma real, no sólo dónde
 *  acabó la restauración. */
async function recordFrames(page: Page) {
  await page.evaluate(() => {
    const samples: number[] = [];
    (window as unknown as { __crmFrames: number[] }).__crmFrames = samples;
    const tick = () => {
      const panel = document.getElementById("crm-content");
      if (panel && document.getElementById("crm-pipeline")) samples.push(panel.scrollTop);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}
const frames = (page: Page) =>
  page.evaluate(() => (window as unknown as { __crmFrames: number[] }).__crmFrames.slice(0, 20));

test.afterEach(async () => {
  for (const userId of owners) {
    await db.crmLead.deleteMany({ where: { assignedToUserId: userId } });
    await db.user.deleteMany({ where: { id: userId } });
    owners.delete(userId);
  }
});
test.afterAll(() => db.$disconnect());

test("volver de un lead deja el listado en su posición desde el primer frame", async ({ page }, info) => {
  const { leads, browserErrors } = await fixture(page);
  const listUrl = page.url();

  for (const back of ["link", "browser"] as const) {
    const card = leadLink(page, leads[25].id);
    await card.evaluate(element => element.scrollIntoView({ block: "center" }));
    const top = await offset(page);
    expect(top).toBeGreaterThan(300);
    await page.screenshot({ path: info.outputPath(`${back}-1-listado.png`) });

    await card.click();
    await expect(page).toHaveURL(`${new URL("/comercial/crm/", listUrl).href}${leads[25].id}`);
    const returnLink = returnToList(page);
    await expect(returnLink).toBeVisible();
    // El detalle abre arriba, no heredando el scroll del listado.
    expect(await offset(page)).toBe(0);

    await recordFrames(page);
    if (back === "link") await returnLink.click();
    else await page.goBack();
    await expect(page).toHaveURL(listUrl);
    await expect(page.locator("#crm-pipeline")).toBeVisible();
    await page.screenshot({ path: info.outputPath(`${back}-2-vuelta.png`) });

    // Sin animación ni salto: el primer frame del listado ya está en su sitio.
    const painted = await frames(page);
    expect(painted.length).toBeGreaterThan(0);
    expect({ back, painted }).toEqual({ back, painted: painted.map(() => top) });
    await expect.poll(() => offset(page)).toBe(top);
  }

  // Un enlace normal al pipeline (sin procedencia) sí empieza arriba.
  await page.goto(`/comercial/crm/${leads[25].id}`);
  await returnToList(page).click();
  await expect(page).toHaveURL(new URL("/comercial/crm", listUrl).href);
  await expect.poll(() => offset(page)).toBe(0);
  expect(browserErrors).toEqual([]);
});

test("la ficha nunca muestra datos viejos al volver a entrar", async ({ page }) => {
  const { leads, browserErrors } = await fixture(page);
  const lead = leads[3];
  const listUrl = page.url();
  const leadUrl = `${new URL("/comercial/crm/", listUrl).href}${lead.id}`;
  const open = async () => {
    await leadLink(page, lead.id).click();
    await expect(page).toHaveURL(leadUrl);
  };
  const backByLink = async () => {
    await returnToList(page).click();
    await expect(page).toHaveURL(listUrl);
  };

  await open();
  // 1. Edición propia de un contacto. La entrada del historial de la ficha
  //    quedó con el payload ANTERIOR a esta edición: volver atrás y adelante lo
  //    reproduce tal cual (el router no mira la caducidad en atrás/adelante),
  //    y antes de este arreglo hacía falta recargar la página para ver el
  //    cambio. Se prueba primero, sin pasar antes por un enlace normal.
  await onScreen(page.getByRole("button", { name: /editar/i })).click();
  const edited = `Contacto renombrado ${Date.now().toString().slice(-5)}`;
  await page.locator('form input[type="text"]').first().fill(edited);
  await page.getByRole("button", { name: /guardar/i }).first().click();
  await expect(onScreen(page.getByText(edited))).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(listUrl);
  await page.goForward();
  await expect(page).toHaveURL(leadUrl);
  await expect(onScreen(page.getByText(edited))).toBeVisible();

  // 2. La misma vuelta, pero con el «Volver al pipeline» de la ficha y
  //    volviendo a tocar la tarjeta.
  await backByLink();
  await open();
  await expect(onScreen(page.getByText(edited))).toBeVisible();

  // 3. Cambio hecho FUERA de la pestaña (otro comercial o el servidor MCP).
  const external = `Contacto externo ${Date.now().toString().slice(-5)}`;
  await db.crmContact.updateMany({ where: { leadId: lead.id }, data: { name: external } });
  await db.crmLead.update({ where: { id: lead.id }, data: { notes: "Nota puesta por fuera" } });
  await page.goBack();
  await expect(page).toHaveURL(listUrl);
  await page.goForward();
  await expect(page).toHaveURL(leadUrl);
  await expect(onScreen(page.getByText(external))).toBeVisible();

  // 4. Una edición del propio lead (no de contactos) también viaja al listado.
  await onScreen(page.getByRole("button", { name: /próxima acción|set next action/i })).click();
  await page.locator('input[type="date"]').first().fill("2027-01-15");
  await page.getByRole("button", { name: /guardar/i }).first().click();
  await expect(onScreen(page.getByText("15/1/2027"))).toBeVisible();
  await backByLink();
  await open();
  await expect(onScreen(page.getByText("15/1/2027"))).toBeVisible();
  expect(browserErrors).toEqual([]);
});

test("el filtro de origen sobrevive a entrar a un lead y volver, con su posición", async ({ page }, info) => {
  const { leads, browserErrors } = await fixture(page);
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });
  const importedCard = page.locator(`a[href="/comercial/crm/${leads[MANUAL_LEADS + 5].id}"]`).filter({ visible: true });

  await expect(importedCard).toHaveCount(1);
  await filter.selectOption("manual");
  await expect(page).toHaveURL(/origin=manual/);
  await expect(importedCard).toHaveCount(0); // ya sólo se ven los "manual"
  const listUrl = page.url();

  const card = leadLink(page, leads[25].id);
  await card.evaluate(element => element.scrollIntoView({ block: "center" }));
  const top = await offset(page);
  expect(top).toBeGreaterThan(300);
  await page.screenshot({ path: info.outputPath("origen-1-listado-filtrado.png") });

  await card.click();
  await expect(page).toHaveURL(`${new URL("/comercial/crm/", listUrl).href}${leads[25].id}`);
  await expect(returnToList(page)).toBeVisible();

  await recordFrames(page);
  await returnToList(page).click();
  await expect(page).toHaveURL(listUrl);
  await expect(page.locator("#crm-pipeline")).toBeVisible();
  await page.screenshot({ path: info.outputPath("origen-2-vuelta.png") });

  // Mismo filtro (en la URL y en el selector), misma lista y misma posición
  // desde el primer fotograma.
  await expect(filter).toHaveValue("manual");
  await expect(importedCard).toHaveCount(0);
  const painted = await frames(page);
  expect(painted.length).toBeGreaterThan(0);
  expect({ painted }).toEqual({ painted: painted.map(() => top) });
  await expect.poll(() => offset(page)).toBe(top);
  expect(browserErrors).toEqual([]);
});

test("el listado refleja la edición de un contacto al volver", async ({ page }) => {
  const { leads, browserErrors } = await fixture(page);
  const lead = leads[3];
  const cards = page.locator('[data-testid="crm-lead-card"]').filter({ visible: true });
  const callLink = (phone: string) => page.locator(`a[href="tel:${phone}"]`);
  // Buscar hasta dejar UN solo resultado: así la revalidación del listado toma
  // el camino de una sola página, que es el que comparaba cuatro campos y se
  // tragaba los cambios de contacto.
  await page.getByRole("searchbox").fill(lead.name);
  await expect(cards).toHaveCount(1);
  await expect(callLink("+573001112233").filter({ visible: true })).toHaveCount(1);

  await leadLink(page, lead.id).click();
  await expect(page).toHaveURL(new RegExp(`/comercial/crm/${lead.id}$`));
  await onScreen(page.getByRole("button", { name: /editar/i })).click();
  await page.locator('form input[type="tel"]').first().fill("3009998877");
  await page.getByRole("button", { name: /guardar/i }).first().click();
  await expect(onScreen(page.getByText("+573009998877"))).toBeVisible();

  // La revalidación del listado al volver: esperamos SU respuesta, que es la
  // que ya trae el número nuevo, antes de mirar la tarjeta.
  const listRefresh = page.waitForResponse(res =>
    /\/api\/crm\/leads\?/.test(res.url()) && res.request().method() === "GET");
  await returnToList(page).click();
  await expect(page).toHaveURL(/\/comercial\/crm$/);
  // Ojo: hasta que el pipeline no está montado, lo que se ve es la ficha (que
  // sí tiene el número nuevo) y cualquier aserción pasaría de rebote.
  await expect(page.locator("#crm-pipeline")).toBeVisible();
  await expect(cards).toHaveCount(1);
  await listRefresh;

  // La tarjeta tiene que acabar llamando al número nuevo, sin recargar.
  await expect(callLink("+573009998877").filter({ visible: true })).toHaveCount(1);
  await expect(callLink("+573001112233")).toHaveCount(0);
  expect(browserErrors).toEqual([]);
});

test("una respuesta vieja de la ficha no pisa a una más nueva", async ({ page }) => {
  const { leads, browserErrors } = await fixture(page);
  const lead = leads[7];
  await leadLink(page, lead.id).click();
  await expect(page).toHaveURL(new RegExp(`/comercial/crm/${lead.id}$`));
  // La ficha pinta cada sección dos veces (columna móvil y de escritorio) y
  // sólo una es visible: se cuentan las visibles, que es estable, en vez de
  // resolver «la primera visible».
  const enPantalla = (text: string) => page.getByText(text).filter({ visible: true }).count();
  await expect.poll(() => enPantalla("Contacto 8")).toBe(1);

  // El payload de AHORA, con el contacto viejo: es el que una petición lenta
  // devolverá TARDE, cuando en pantalla ya esté el nuevo.
  const stale = await (await page.request.get(`/api/crm/leads/${lead.id}`)).text();
  expect(stale).toContain("Contacto 8");

  // Se retiene la primera revalidación desde dentro de la página (page.route
  // no sirve: serializa los handlers y la segunda petición no saldría).
  // El doble respeta la cancelación, como haría un fetch de verdad.
  await page.evaluate(([path, body]) => {
    const original = window.fetch.bind(window);
    let seen = 0;
    const slot = window as unknown as { __release?: () => void };
    window.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes(path) || ++seen !== 1) return original(input, init);
      await new Promise<void>(resolve => { slot.__release = resolve; });
      if (init?.signal?.aborted) throw new DOMException("cancelada", "AbortError");
      return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    };
  }, [`/api/crm/leads/${lead.id}`, stale] as const);

  // Petición 1: sale con los datos viejos y se queda retenida.
  await page.waitForTimeout(1600); // supera el throttle de 1,5 s
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => page.evaluate(() =>
    typeof (window as unknown as { __release?: () => void }).__release === "function")).toBe(true);

  // Cambio externo + petición 2: esta sí responde, y pinta lo nuevo.
  await db.crmContact.updateMany({ where: { leadId: lead.id }, data: { name: "Contacto de otra pestaña" } });
  await page.waitForTimeout(1600);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => enPantalla("Contacto de otra pestaña")).toBe(1);

  // Se libera la vieja: no puede devolver la ficha al contacto anterior.
  await page.evaluate(() => (window as unknown as { __release?: () => void }).__release?.());
  await page.waitForTimeout(1500);
  expect(await enPantalla("Contacto de otra pestaña")).toBe(1);
  expect(await enPantalla("Contacto 8")).toBe(0);
  expect(browserErrors).toEqual([]);
});
