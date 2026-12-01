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
/** Uno de cada cinco leads del fixture es «importado» y el resto «manual».
 *  Intercalados, no en bloque: si los importados quedan todos al final, no
 *  entran en el primer lote de 30 y la lista móvil no los llega a pintar —
 *  con eso, una prueba sobre el filtro de origen no vería nunca el defecto. */
const esImportado = (index: number) => index % 5 === 4;

/** `total` leads en la misma etapa. Con más de `KANBAN_CAP` (500) la carga
 *  progresiva se corta en 510 y queda cursor: es el escenario del aviso del
 *  kanban y del «Cargar más» que no puede descartarse. */
async function fixture(page: Page, total = 60) {
  const browserErrors: string[] = [];
  page.on("pageerror", error => {
    // WebKit reporta como error de página cualquier fetch que el navegador
    // corta —el de /api/version del service worker, o uno del listado que
    // quedaba en vuelo cuando la prueba navega—: no es un error del código.
    if (!error.message.endsWith("due to access control checks.")) browserErrors.push(error.message);
  });
  await db.crmCountry.upsert({
    where: { code: "CO" },
    update: { enabled: true },
    create: { code: "CO", name: "Colombia", enabled: true, currency: "COP" },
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
  await db.crmLead.createMany({ data: Array.from({ length: total }, (_, i) => ({
    name: `Lead de prueba ${String(i + 1).padStart(2, "0")}`,
    countryCode: "CO", stage: "nuevo" as const,
    ...(esImportado(i)
      ? { createdVia: "import" as const, dataSource: "other" as const }
      : { createdVia: "manual" as const, dataSource: "web_research" as const }),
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
/** La referencia de scroll se mide EN EL CLIC, en el mismo instante en que la
 *  guarda el restaurador compartido (su manejador de clic en captura). Medida
 *  antes, cualquier cambio de alto entre la medición y el clic —el indicador
 *  de carga, p. ej.— la dejaba desfasada unos píxeles. */
async function medirEnElClic(page: Page) {
  await page.evaluate(() => {
    const slot = window as unknown as { __alClic: { scroll: number; tarjeta: number | null } | null };
    slot.__alClic = null;
    document.addEventListener("click", event => {
      const panel = document.getElementById("crm-content");
      if (!panel) return;
      const enlace = event.target instanceof Element
        ? event.target.closest('a[href^="/comercial/crm/"]') : null;
      slot.__alClic = {
        scroll: panel.scrollTop,
        // Dónde se veía la tarjeta en la pantalla: es lo que percibe el
        // comercial, y no depende de que lo de ARRIBA mida igual al volver.
        tarjeta: enlace ? Math.round(enlace.getBoundingClientRect().top) : null,
      };
    }, true);
  });
  return async () => {
    const medida = await page.evaluate(() =>
      (window as never as { __alClic: { scroll: number; tarjeta: number | null } | null }).__alClic);
    expect(medida).not.toBeNull();
    return medida!;
  };
}

/** Dónde se ve ahora esa tarjeta respecto a la pantalla. */
const posicionDeLaTarjeta = (page: Page, id: string) =>
  leadLink(page, id).evaluate(element => Math.round(element.getBoundingClientRect().top));

/** El botón del estado de error del listado. */
const reintentar = (page: Page) => page.getByRole("button", { name: "Reintentar", exact: true });
/** El aviso del listado en error: comparte `role="status"` con el botón, que
 *  es lo que lo distingue del toast (que trae el mismo texto). */
const bloqueDeError = (page: Page) =>
  page.getByRole("status").filter({ has: page.getByRole("button", { name: "Reintentar", exact: true }) });

/** Un enlace del shell (nav inferior en móvil, cabecera en escritorio: los
 *  dos están en el DOM y sólo uno es visible). */
const enlaceDelShell = (page: Page, nombre: string) =>
  onScreen(page.getByRole("link", { name: nombre, exact: true }));
/** El «Volver al pipeline» de la ficha. Ojo: el nav de escritorio del layout
 *  tiene otro enlace al pipeline (un push normal) dentro del mismo scroller. */
const returnToList = (page: Page) =>
  onScreen(page.getByRole("link", { name: "Volver al pipeline" }));
const offset = (page: Page) => scroller(page).evaluate(element => element.scrollTop);

/** Muestrea el scroll del panel en CADA frame desde que se arma, incluidos los
 *  de antes de que el listado se monte. El marcador común es el buscador, que
 *  sólo existe en el listado: la medición empieza en su primer frame, que es
 *  el primer fotograma pintado de la vuelta, y no se corta a las 20 muestras.
 *  Así un salto en cualquier punto de la restauración queda registrado. */
async function recordFrames(page: Page) {
  await page.evaluate(() => {
    const samples: { top: number; listo: boolean }[] = [];
    (window as unknown as { __crmFrames: typeof samples }).__crmFrames = samples;
    const tick = () => {
      const panel = document.getElementById("crm-content");
      if (panel && samples.length < 600) {
        samples.push({ top: panel.scrollTop, listo: !!panel.querySelector('input[type="search"]') });
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

/** Los fotogramas desde que el listado está en pantalla. */
async function paintedFrames(page: Page): Promise<number[]> {
  const samples = await page.evaluate(() =>
    (window as unknown as { __crmFrames: { top: number; listo: boolean }[] }).__crmFrames);
  const first = samples.findIndex(sample => sample.listo);
  return first < 0 ? [] : samples.slice(first).filter(sample => sample.listo).map(sample => sample.top);
}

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
  const topAlClic = await medirEnElClic(page);

  for (const back of ["link", "browser"] as const) {
    const card = leadLink(page, leads[25].id);
    await card.evaluate(element => element.scrollIntoView({ block: "center" }));
    await page.screenshot({ path: info.outputPath(`${back}-1-listado.png`) });

    await card.click();
    const alClic = await topAlClic();
    expect(alClic.scroll).toBeGreaterThan(300);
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

    // Sin animación ni salto: todos los fotogramas del listado en la MISMA
    // posición, desde el primero.
    const painted = await paintedFrames(page);
    expect(painted.length).toBeGreaterThan(0);
    expect({ back, posiciones: [...new Set(painted)].length }).toEqual({ back, posiciones: 1 });
    // Y la tarjeta se ve donde estaba al pulsarla. Es la referencia buena: el
    // `scrollTop` puede quedar unos píxeles distinto si lo que hay ARRIBA de
    // la lista cambia de alto entre el clic y la vuelta, y eso el comercial no
    // lo ve. Se deja como dato.
    await expect.poll(async () =>
      Math.abs(await posicionDeLaTarjeta(page, leads[25].id) - alClic.tarjeta!)).toBeLessThanOrEqual(1);
    info.annotations.push({ type: "scroll", description: `${back}: clic ${alClic.scroll}, vuelta ${await offset(page)}` });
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

  // 4. Entrar «hacia adelante» tras haber vuelto atrás: otra forma de que el
  //    router reproduzca la entrada guardada.
  const otro = `Contacto adelante ${Date.now().toString().slice(-5)}`;
  await onScreen(page.getByRole("button", { name: /editar/i })).click();
  await page.locator('form input[type="text"]').first().fill(otro);
  await page.getByRole("button", { name: /guardar/i }).first().click();
  await expect(onScreen(page.getByText(otro))).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(listUrl);
  await page.goForward();
  await expect(page).toHaveURL(leadUrl);
  await expect(onScreen(page.getByText(otro))).toBeVisible();

  // 5. Una edición del propio lead (no de contactos) también viaja al listado.
  await onScreen(page.getByRole("button", { name: /próxima acción|set next action/i })).click();
  await page.locator('input[type="date"]').first().fill("2027-01-15");
  await page.getByRole("button", { name: /guardar/i }).first().click();
  await expect(onScreen(page.getByText("15/1/2027"))).toBeVisible();
  await backByLink();
  await open();
  await expect(onScreen(page.getByText("15/1/2027"))).toBeVisible();
  expect(browserErrors).toEqual([]);
});

/** Control de las lecturas del listado desde dentro de la página: se puede
 *  retener la de un origen concreto, soltarla cuando convenga o hacerla
 *  fallar. Sirve para forzar respuestas fuera de orden. */
async function controlarLecturas(page: Page, retenidosDeEntrada?: string[]) {
  const semilla = retenidosDeEntrada ?? [];
  // Con semilla se instala ANTES de navegar (sobrevive a la carga) para poder
  // retener la lectura que el listado lanza al montarse.
  const cuerpo = (iniciales: string[]) => {
    type Retenida = { resolve: () => void; fail: boolean };
    const slot = window as unknown as {
      __retener: (origin: string) => void;
      __soltar: (origin: string, fail?: boolean) => Promise<void>;
      __retenidas: Record<string, Retenida[]>;
      __pedidas: string[];
      __primeras: string[];
      __altas: number;
    };
    const retener = new Set<string>(iniciales);
    slot.__retenidas = {};
    slot.__pedidas = [];
    slot.__primeras = [];
    slot.__altas = 0;
    slot.__retener = origin => retener.add(origin);
    slot.__soltar = async (origin, fail = false) => {
      retener.delete(origin); // las páginas siguientes de esa lectura ya pasan
      for (const espera of slot.__retenidas[origin] ?? []) { espera.fail = fail; espera.resolve(); }
      slot.__retenidas[origin] = [];
      await new Promise(r => setTimeout(r, 60));
    };
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      // Las altas (POST) también se pueden retener, para soltarlas tarde.
      if (url.includes("/api/crm/leads") && (init?.method ?? "GET").toUpperCase() === "POST") {
        slot.__altas++;
        if (retener.has("alta")) {
          const espera: Retenida = { resolve: () => undefined, fail: false };
          await new Promise<void>(resolve => {
            espera.resolve = resolve;
            (slot.__retenidas.alta ??= []).push(espera);
          });
        }
        return original(input, init);
      }
      if (!url.includes("/api/crm/leads?")) return original(input, init);
      const params = new URL(url, location.href).searchParams;
      const origin = params.get("origin") ?? "todos";
      slot.__pedidas.push(origin);
      // Sin cursor = una lectura nueva (las demás son páginas de ésa).
      if (!params.get("cursor")) slot.__primeras.push(origin);
      if (retener.has(origin)) {
        const espera: Retenida = { resolve: () => undefined, fail: false };
        await new Promise<void>(resolve => {
          espera.resolve = resolve;
          (slot.__retenidas[origin] ??= []).push(espera);
        });
        if (espera.fail) return new Response("{}", { status: 500 });
      }
      return original(input, init);
    };
  };
  if (semilla.length) await page.addInitScript(cuerpo, semilla);
  else await page.evaluate(cuerpo, semilla);
  return {
    retener: (origin: string) => page.evaluate(o => (window as never as { __retener: (o: string) => void }).__retener(o), origin),
    soltar: (origin: string, fail = false) => page.evaluate(([o, f]) =>
      (window as never as { __soltar: (o: string, f: boolean) => Promise<void> }).__soltar(o as string, f as boolean),
      [origin, fail] as [string, boolean]),
  };
}

/** Adelanta el reloj de la página: la ventana del refresco de fondo (60 s) se
 *  mide con `Date.now()`, y sin salir de ella un refoco no lee nada y la
 *  prueba no distinguiría versiones. Se instala antes de navegar. */
async function instalarReloj(page: Page) {
  await page.addInitScript(() => {
    let desfase = 0;
    const real = Date.now.bind(Date);
    Date.now = () => real() + desfase;
    (window as unknown as { __avanzar: (ms: number) => void }).__avanzar = ms => { desfase += ms; };
  });
  return (ms: number) =>
    page.evaluate(m => (window as never as { __avanzar: (ms: number) => void }).__avanzar(m), ms);
}

/** Selector, URL y TODAS las tarjetas visibles describen el mismo origen. */
async function coherente(page: Page, origen: "" | "manual" | "import" | "apollo", tarjetas: number) {
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });
  await expect.poll(async () => ({
    selector: await filter.inputValue(),
    url: new URL(page.url()).searchParams.get("origin") ?? "",
    cargando: (await filter.getAttribute("aria-busy")) === "true",
  }), { timeout: 15_000 }).toEqual({ selector: origen, url: origen, cargando: false });
  const cards = page.locator('[data-testid="crm-lead-card"]').filter({ visible: true });
  await expect.poll(() => cards.count(), { timeout: 15_000 }).toBe(tarjetas);
  const etiquetas: string | null = { "": null, manual: "Manual", import: "Importado", apollo: null }[origen];
  if (etiquetas) {
    expect(await cards.filter({ hasText: etiquetas }).count()).toBe(tarjetas);
  }
}

/** Elegir un origen y entrar a un lead ANTES de que lleguen sus filas.
 *  La URL representa el origen PEDIDO y se escribe en el gesto, así que al
 *  volver manda la URL: se conserva la elección del comercial y la caché del
 *  origen anterior se descarta (guarda de #665), así que el listado arranca
 *  vacío y arriba. Es la consecuencia aceptada al retirar la confirmación
 *  asíncrona del origen (ronda 8): nunca se pintan filas de un origen bajo
 *  otro filtro ya asentado, y ninguna respuesta escribe la URL.
 *  En la práctica la posición no se pierde: el restaurador compartido sigue
 *  armado y la alcanza en cuanto llegan las filas del filtro. */
test("elegir un origen y entrar a un lead antes de que cargue conserva la elección", async ({ page }, info) => {
  const { leads, browserErrors } = await fixture(page);
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });
  const importado = page.locator(`a[href="/comercial/crm/${leads[4].id}"]`).filter({ visible: true });
  await expect(importado).toHaveCount(1);

  const card = leadLink(page, leads[25].id);
  await card.evaluate(element => element.scrollIntoView({ block: "center" }));
  const topAlClic = await medirEnElClic(page);

  // Se elige «Manual» y su respuesta no llega; la URL ya lo dice.
  const lecturas = await controlarLecturas(page);
  await lecturas.retener("manual");
  await filter.selectOption("manual");
  await expect(page).toHaveURL(/origin=manual/);
  await card.click();
  const alClic = await topAlClic();
  expect(alClic.scroll).toBeGreaterThan(300);
  await expect(page).toHaveURL(new RegExp(`/comercial/crm/${leads[25].id}$`));
  // La ficha no hereda el parámetro de la pantalla anterior.
  expect(new URL(page.url()).search).toBe("");

  await recordFrames(page);
  await returnToList(page).click();
  await expect(page.locator("#crm-pipeline")).toBeVisible();
  await lecturas.soltar("manual");
  await page.waitForTimeout(1200);

  // Manda la URL: Manual con sus 48 filas.
  await coherente(page, "manual", 48);
  await expect(importado).toHaveCount(0);
  // El primer fotograma está arriba (la lista está vacía): en ningún momento
  // se ven las filas del origen anterior en la posición guardada, que es lo
  // que hacía la conducta retirada. En cuanto llegan las de Manual —acá se
  // sueltan en el acto— el restaurador compartido sigue armado y alcanza la
  // posición de antes, sin posiciones intermedias: no hay viaje. Si las filas
  // tardaran más que su plazo, el listado se quedaría arriba; la posición no
  // está garantizada en este caso y la elección sí.
  // Acá la tarjeta NO puede medirse respecto a la pantalla: la lista cambió de
  // contenido (desaparecieron los importados que iba antes), así que la
  // tarjeta sube de sitio con toda razón. Lo que se comprueba es que no hay
  // viaje y que el scroll recuperado es el del clic salvo unos píxeles.
  await expect.poll(async () => (await paintedFrames(page)).length).toBeGreaterThan(0);
  const asentado = await offset(page);
  const painted = await paintedFrames(page);
  expect(painted[0]).toBeLessThan(asentado / 2);
  expect(painted.filter(sample => sample !== asentado && sample > asentado / 2)).toEqual([]);
  expect(Math.abs(asentado - alClic.scroll)).toBeLessThanOrEqual(20);
  await page.screenshot({ path: info.outputPath("origen-sin-confirmar.png") });
  expect(browserErrors).toEqual([]);
});

test("elegir un origen, esperar sus filas y entrar a un lead conserva filtro y posición", async ({ page }) => {
  const { leads, browserErrors } = await fixture(page);
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });
  const importado = page.locator(`a[href="/comercial/crm/${leads[4].id}"]`).filter({ visible: true });

  // Ahora sí se deja llegar la respuesta: el filtro queda confirmado.
  await filter.selectOption("manual");
  await expect(page).toHaveURL(/origin=manual/);
  await expect(importado).toHaveCount(0);

  const card = leadLink(page, leads[25].id);
  await card.evaluate(element => element.scrollIntoView({ block: "center" }));
  const topAlClic = await medirEnElClic(page);
  await card.click();
  const alClic = await topAlClic();
  expect(alClic.scroll).toBeGreaterThan(300);
  await expect(page).toHaveURL(new RegExp(`/comercial/crm/${leads[25].id}$`));

  await recordFrames(page);
  await returnToList(page).click();
  await expect(page.locator("#crm-pipeline")).toBeVisible();

  await expect(page).toHaveURL(/origin=manual/);
  await expect(filter).toHaveValue("manual");
  await expect(importado).toHaveCount(0);
  const painted = await paintedFrames(page);
  expect(painted.length).toBeGreaterThan(0);
  expect([...new Set(painted)].length).toBe(1);
  await expect.poll(async () =>
    Math.abs(await posicionDeLaTarjeta(page, leads[25].id) - alClic.tarjeta!)).toBeLessThanOrEqual(1);
  expect(browserErrors).toEqual([]);
});

test("al guardar durante una lectura lenta, el aviso de actualizando se apaga", async ({ page }) => {
  const { leads, browserErrors } = await fixture(page);
  const lead = leads[9];
  await leadLink(page, lead.id).click();
  await expect(page).toHaveURL(new RegExp(`/comercial/crm/${lead.id}$`));

  // Las lecturas de la ficha tardan 5 s; las escrituras siguen normales.
  await page.evaluate(path => {
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const leyendo = url.includes(path) && (init?.method ?? "GET").toUpperCase() === "GET";
      if (leyendo) await new Promise(resolve => setTimeout(resolve, 5000));
      return original(input, init);
    };
  }, `/api/crm/leads/${lead.id}`);

  await page.waitForTimeout(1600);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByText("Actualizando…").filter({ visible: true })).toHaveCount(1);

  // Se guarda con la lectura en vuelo: al cancelarla, el aviso debe apagarse.
  await onScreen(page.getByRole("button", { name: /próxima acción|establecer próxima acción/i })).click();
  await page.locator('input[type="date"]').first().fill("2027-02-20");
  await page.getByRole("button", { name: /guardar/i }).first().click();
  await expect(page.getByText("Actualizando…")).toHaveCount(0);
  await expect(page.getByText("No se pudo actualizar")).toHaveCount(0);
  expect(browserErrors).toEqual([]);
});

test("la tarjeta del listado refleja lo editado en la ficha al volver", async ({ page }) => {
  const { leads, browserErrors } = await fixture(page);
  const lead = leads[3];
  const cards = page.locator('[data-testid="crm-lead-card"]').filter({ visible: true });
  const card = cards.first();
  const callLink = (phone: string) => page.locator(`a[href="tel:${phone}"]`);
  // Buscar hasta dejar UN solo resultado: así la revalidación del listado toma
  // el camino de una sola página, que es el que comparaba cuatro campos y se
  // tragaba los cambios de contacto.
  await page.getByRole("searchbox").fill(lead.name);
  await expect(cards).toHaveCount(1);
  await expect(callLink("+573001112233").filter({ visible: true })).toHaveCount(1);
  // El kanban de escritorio no pinta la etapa en la tarjeta (va por columnas);
  // la insignia sólo existe en la lista móvil.
  const esMovil = (page.viewportSize()?.width ?? 0) < 1024;
  if (esMovil) await expect(card).toContainText("Nuevo");

  const volverYMirarLaTarjeta = async () => {
    // Se espera la respuesta de la revalidación del listado: es la que ya trae
    // el dato nuevo, y sin ella la aserción correría antes de tiempo.
    const refresco = page.waitForResponse(res =>
      /\/api\/crm\/leads\?/.test(res.url()) && res.request().method() === "GET");
    await returnToList(page).click();
    await expect(page).toHaveURL(/\/comercial\/crm$/);
    // Ojo: hasta que el pipeline no está montado, lo que se ve es la ficha y
    // cualquier aserción pasaría de rebote.
    await expect(page.locator("#crm-pipeline")).toBeVisible();
    await expect(cards).toHaveCount(1);
    await refresco;
  };

  // ── Contacto: el teléfono del botón «Llamar» de la tarjeta.
  await leadLink(page, lead.id).click();
  await expect(page).toHaveURL(new RegExp(`/comercial/crm/${lead.id}$`));
  await onScreen(page.getByRole("button", { name: /editar/i })).click();
  await page.locator('form input[type="tel"]').first().fill("3009998877");
  await page.getByRole("button", { name: /guardar/i }).first().click();
  await expect(onScreen(page.getByText("+573009998877"))).toBeVisible();
  await volverYMirarLaTarjeta();
  await expect(callLink("+573009998877").filter({ visible: true })).toHaveCount(1);
  await expect(callLink("+573001112233")).toHaveCount(0);

  // ── Etapa: la insignia de la tarjeta (móvil) y el contador de la etapa.
  await leadLink(page, lead.id).click();
  await expect(page).toHaveURL(new RegExp(`/comercial/crm/${lead.id}$`));
  await onScreen(page.getByRole("button", { name: "Nuevo", exact: true })).click();
  const hoja = page.getByRole("dialog");
  await hoja.getByRole("button", { name: "Contactado", exact: true }).click();
  await hoja.getByRole("button", { name: "Guardar cambios", exact: true }).click();
  await expect(hoja).toHaveCount(0);
  await volverYMirarLaTarjeta();
  await expect(page.getByRole("button", { name: /^Contactado\s*1$/ })).toBeVisible();
  if (esMovil) {
    await expect(card).toContainText("Contactado");
    await expect(card).not.toContainText("Nuevo");
  }

  // La próxima acción NO se pinta en la tarjeta del listado (sólo en la ficha
  // y en «Hoy»), así que acá no hay nada que mirar: se comprueba en la ficha,
  // en «la ficha nunca muestra datos viejos al volver a entrar».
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

// ── Carreras del filtro de origen ────────────────────────────────────────
// Todas terminan igual: selector, URL y TODAS las tarjetas del mismo origen,
// con el conteo esperado. Las respuestas se retienen y se sueltan (o se hacen
// fallar) fuera de orden desde dentro de la página.

test("origen pendiente + búsqueda: la búsqueda va con el origen pedido", async ({ page }) => {
  const { leads, browserErrors } = await fixture(page);
  const lecturas = await controlarLecturas(page);
  const importado = leads.filter((_l, i) => esImportado(i))[0];

  await lecturas.retener("manual");
  await page.getByRole("combobox", { name: "Origen", exact: true }).selectOption("manual");
  // Se busca un IMPORTADO mientras «Manual» sigue en vuelo.
  await page.getByRole("searchbox").fill(importado.name);
  await page.waitForTimeout(900);
  await lecturas.soltar("manual");

  // La búsqueda salió con origen=manual, así que no hay ninguna tarjeta.
  await coherente(page, "manual", 0);
  expect(browserErrors).toEqual([]);
});

test("origen pendiente + etapa: la etapa va con el origen pedido", async ({ page }) => {
  const { browserErrors } = await fixture(page);
  const lecturas = await controlarLecturas(page);

  await lecturas.retener("manual");
  await page.getByRole("combobox", { name: "Origen", exact: true }).selectOption("manual");
  await page.getByRole("button", { name: /^Nuevo\s+\d+$/ }).click();
  await page.waitForTimeout(600);
  await lecturas.soltar("manual");

  // Todos los leads son de etapa «nuevo»: quedan los 48, cero importados.
  await coherente(page, "manual", 48);
  expect(browserErrors).toEqual([]);
});

test("refoco con un origen pendiente no pisa nada", async ({ page }) => {
  const { browserErrors } = await fixture(page);
  const lecturas = await controlarLecturas(page);

  await lecturas.retener("manual");
  await page.getByRole("combobox", { name: "Origen", exact: true }).selectOption("manual");
  // El refresco de fondo no puede colarse con otra tupla ni pisar lo pedido.
  // (OJO: contra 90869400 esta prueba NO falla, porque allí el refresco de
  //  montaje deja el throttle de 60 s cerrado y el refoco ni se dispara; el
  //  revisor tuvo que esperarlo. Queda como guarda del invariante: toda
  //  lectura, también la de fondo, sale con la tupla completa.)
  await page.waitForTimeout(400);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForTimeout(600);
  await lecturas.soltar("manual");

  await coherente(page, "manual", 48);
  expect(browserErrors).toEqual([]);
});

test("A→B con A fallando mientras B sigue pendiente", async ({ page }) => {
  const { browserErrors } = await fixture(page);
  const lecturas = await controlarLecturas(page);
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });

  // Las dos retenidas: A falla ANTES de que B llegue, que es cuando el fallo
  // de una lectura ya descartada podía llevarse por delante el estado.
  await lecturas.retener("manual");
  await lecturas.retener("import");
  await filter.selectOption("manual");
  await page.waitForTimeout(300);
  await filter.selectOption("import");
  await page.waitForTimeout(300);
  await lecturas.soltar("manual", true);  // A falla, con B todavía en vuelo
  await page.waitForTimeout(400);
  // El fallo de A no puede revertir el selector ni avisar: no es la vigente.
  await expect(filter).toHaveValue("import");
  await expect(page.getByText("No se pudo cargar el listado")).toHaveCount(0);

  await lecturas.soltar("import");
  await coherente(page, "import", 12);
  expect(browserErrors).toEqual([]);
});

test("buscar y abrir una tarjeta antes del debounce no toca la URL de la ficha", async ({ page }) => {
  const { leads, browserErrors } = await fixture(page);
  const lecturas = await controlarLecturas(page);
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });

  await filter.selectOption("manual");
  await coherente(page, "manual", 48);

  // Se teclea y se entra a un lead ANTES de que arranque el debounce (350 ms).
  await page.evaluate(() => { (window as never as { __pedidas: string[] }).__pedidas.length = 0; });
  await page.getByRole("searchbox").fill("Lead de prueba 06");
  await leadLink(page, leads[5].id).click();
  await expect(page).toHaveURL(new RegExp(`/comercial/crm/${leads[5].id}$`));
  await page.waitForTimeout(1500);

  // Ni una lectura del listado tras desmontar, y la URL de la ficha intacta.
  expect(await page.evaluate(() => (window as never as { __pedidas: string[] }).__pedidas)).toEqual([]);
  expect(new URL(page.url()).search).toBe("");
  expect(browserErrors).toEqual([]);
});

test("el fallo de la lectura anterior no borra la búsqueda recién tecleada", async ({ page }) => {
  const { leads, browserErrors } = await fixture(page);
  const lecturas = await controlarLecturas(page);
  const buscador = page.getByRole("searchbox");
  const nombre = leads[5].name;

  await lecturas.retener("manual");
  await page.getByRole("combobox", { name: "Origen", exact: true }).selectOption("manual");
  await page.waitForTimeout(200);
  await buscador.fill(nombre);          // escrito, aún sin lanzar
  await lecturas.soltar("manual", true); // falla la lectura anterior
  await page.waitForTimeout(1200);

  // El texto es suyo: no se borra ni se pierde lo que estaba buscando. Y el
  // origen elegido tampoco se revierte (ronda 9: revertirlo era escribir la
  // URL desde una respuesta), así que la lectura del debounce sale con los dos
  // —su búsqueda dentro de «Manual»— y es la que acaba en pantalla.
  await expect(buscador).toHaveValue(nombre);
  await coherente(page, "manual", 1);
  expect(await page.evaluate(() => {
    try { return JSON.parse(sessionStorage.getItem("crm.pipeline.filters") ?? "{}").q ?? null; }
    catch { return null; }
  })).toBe(nombre);
  expect(browserErrors).toEqual([]);
});

test("el indicador se apaga cuando termina la lectura que lo encendió", async ({ page }) => {
  // Empieza en móvil pase lo que pase: «Cargar más» es de la lista móvil y el
  // aviso «Cargando leads…» es del kanban, y el caso cruza de una a otro.
  await page.setViewportSize({ width: 390, height: 664 });
  // Se instala ANTES de navegar para poder retener la lectura silenciosa del
  // montaje, que es la que «Cargar más» sustituye.
  const lecturas = await controlarLecturas(page, ["todos"]);
  const { browserErrors } = await fixture(page);

  // «Cargar más» (lista móvil) mientras vuela la lectura de fondo: la
  // sustituye. Quien deja de ser la vigente no puede apagar el indicador de
  // otra, y la que sí lo es tiene que apagarlo al terminar.
  await page.getByRole("button", { name: /cargar más/i }).click();
  await page.waitForTimeout(300);
  // Se pasa a escritorio, donde vive el aviso del kanban.
  await page.setViewportSize({ width: 1280, height: 800 });
  await lecturas.soltar("todos");

  await expect.poll(() => page.getByText("Cargando leads…").count(), { timeout: 15_000 }).toBe(0);
  await expect(page.getByRole("combobox", { name: "Origen", exact: true }))
    .not.toHaveAttribute("aria-busy", "true");
  expect(browserErrors).toEqual([]);
});

/** Si falla la lectura de un origen que el comercial acaba de elegir, el
 *  origen pedido NO se revierte: revertirlo significaba reescribir la URL, y
 *  esa escritura asíncrona podía caer sobre otra entrada del historial. El
 *  selector y la URL se quedan en lo pedido, las filas del origen anterior se
 *  esconden (no pueden quedar bajo otro filtro) y en su lugar va el aviso con
 *  «Reintentar». */
test("si falla un cambio de origen, el listado queda en error con «Reintentar»", async ({ page }) => {
  const { browserErrors } = await fixture(page);
  const cards = page.locator('[data-testid="crm-lead-card"]').filter({ visible: true });
  await expect.poll(() => cards.count(), { timeout: 15_000 }).toBe(60);
  const lecturas = await controlarLecturas(page);
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });

  await lecturas.retener("import");
  await filter.selectOption("import");
  await page.waitForTimeout(300);
  await lecturas.soltar("import", true);

  // Lo pedido se queda; de las filas de antes no se ve ninguna.
  await expect(bloqueDeError(page)).toBeVisible();
  await expect(filter).toHaveValue("import");
  await expect(page).toHaveURL(/origin=import/);
  await expect.poll(() => cards.count()).toBe(0);

  // Y el botón lo reintenta: ahora sí llegan sus filas.
  await reintentar(page).click();
  await coherente(page, "import", 12);
  await expect(bloqueDeError(page)).toHaveCount(0);
  expect(browserErrors).toEqual([]);
});

test("A→B→A: sólo la última lectura de A puede confirmar", async ({ page }) => {
  const { browserErrors } = await fixture(page);
  const lecturas = await controlarLecturas(page);
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });

  await lecturas.retener("manual");
  await filter.selectOption("manual");     // A (retenida)
  await page.waitForTimeout(250);
  await filter.selectOption("import");     // B
  await page.waitForTimeout(250);
  await filter.selectOption("manual");     // A otra vez (retenida)
  await page.waitForTimeout(250);
  await lecturas.soltar("manual");         // se sueltan las DOS de A

  await coherente(page, "manual", 48);
  expect(browserErrors).toEqual([]);
});

test("el kanban completo sobrevive a una respuesta descartada", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 }); // kanban
  const { browserErrors } = await fixture(page);
  const lecturas = await controlarLecturas(page);
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });

  await lecturas.retener("manual");
  await filter.selectOption("manual");
  await page.waitForTimeout(250);
  await filter.selectOption("import");
  await page.waitForTimeout(250);
  await filter.selectOption("manual");
  await page.waitForTimeout(250);
  await lecturas.soltar("manual");

  // Las 48 páginas enteras, no sólo la primera de 30.
  await coherente(page, "manual", 48);
  expect(browserErrors).toEqual([]);
});

/** Abre la hoja de alta, pone el nombre y envía. */
async function crearLead(page: Page, nombre: string) {
  await page.getByRole("button", { name: "Nuevo lead" }).click();
  const hoja = page.getByRole("dialog");
  // El país es obligatorio y el admin no tiene uno propio.
  await hoja.locator("select").first().selectOption("CO");
  // El campo del nombre no tiene etiqueta asociada: es el input de texto que
  // sigue a «Nombre del negocio».
  await hoja.locator('input[type="text"]').first().fill(nombre);
  await hoja.getByRole("button", { name: "Crear lead", exact: true }).click();
}

test("un alta que responde tarde no cambia la URL de la ficha", async ({ page }) => {
  const { leads, browserErrors } = await fixture(page);
  const lecturas = await controlarLecturas(page);
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });

  await filter.selectOption("manual");
  await coherente(page, "manual", 48);

  // Se crea un lead y se retiene su respuesta (el alta YA ocurrió en el server).
  // Se visita una ficha y se vuelve, para poder avanzar por historial después
  // (con el alta en vuelo la hoja tapa la pantalla, igual que en el repro).
  await leadLink(page, leads[25].id).click();
  await expect(page).toHaveURL(new RegExp(`/comercial/crm/${leads[25].id}$`));
  await page.goBack();
  await expect(page.locator("#crm-pipeline")).toBeVisible();

  await lecturas.retener("alta");
  await crearLead(page, "Lead creado tarde");
  // El alta tiene que haber SALIDO y estar retenida: sin esto la prueba
  // pasaría aunque el formulario no se hubiese enviado.
  await expect.poll(() => page.evaluate(() => (window as never as { __altas: number }).__altas)).toBe(1);
  await page.goForward();
  await expect(page).toHaveURL(new RegExp(`/comercial/crm/${leads[25].id}$`));
  await page.evaluate(() => { (window as never as { __pedidas: string[] }).__pedidas.length = 0; });
  await lecturas.soltar("alta");
  await page.waitForTimeout(1500);

  // La instancia desmontada no lee ni escribe: URL de la ficha intacta.
  expect(new URL(page.url()).search).toBe("");
  expect(await page.evaluate(() => (window as never as { __pedidas: string[] }).__pedidas)).toEqual([]);
  expect(browserErrors).toEqual([]);
});

test("un alta que responde tarde no pisa el origen que se eligió después", async ({ page }) => {
  const { leads, browserErrors } = await fixture(page);
  const lecturas = await controlarLecturas(page);
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });

  await filter.selectOption("manual");
  await coherente(page, "manual", 48);

  // Primero una ficha y vuelta: con el alta en vuelo su hoja tapa la pantalla,
  // así que el camino de ida y vuelta tiene que ser por historial.
  await leadLink(page, leads[25].id).click();
  await expect(page).toHaveURL(new RegExp(`/comercial/crm/${leads[25].id}$`));
  await page.goBack();
  await expect(page.locator("#crm-pipeline")).toBeVisible();
  await coherente(page, "manual", 48);

  // El alta YA ocurrió en el server; sólo se retiene su respuesta.
  await lecturas.retener("alta");
  await crearLead(page, "Lead creado tarde");
  await expect.poll(() => page.evaluate(() => (window as never as { __altas: number }).__altas)).toBe(1);

  // Se avanza a la ficha —el listado del alta se DESMONTA— y se vuelve: el
  // listado que hay ahora es otra instancia, y el callback del alta sigue
  // apuntando a la anterior.
  await page.goForward();
  await expect(page).toHaveURL(new RegExp(`/comercial/crm/${leads[25].id}$`));
  await page.goBack();
  await expect(page.locator("#crm-pipeline")).toBeVisible();
  await coherente(page, "manual", 48);

  // Con el alta aún en vuelo se cambia a Importado, y sólo después llega.
  await filter.selectOption("import");
  await coherente(page, "import", 12);
  await page.evaluate(() => { (window as never as { __pedidas: string[] }).__pedidas.length = 0; });
  await lecturas.soltar("alta");
  await page.waitForTimeout(1500);

  // Consultar el control de lecturas no lo reabre: la pantalla muerta no pide
  // nada ni confirma su origen viejo en la URL de la que sí está.
  expect(await page.evaluate(() => (window as never as { __pedidas: string[] }).__pedidas)).toEqual([]);
  await coherente(page, "import", 12);
  expect(browserErrors).toEqual([]);
});

test("un alta normal aparece en el listado", async ({ page }) => {
  const { browserErrors } = await fixture(page);
  await crearLead(page, "Lead recién creado");

  // Sin última actividad, el lead nuevo va al final: aparece cuando llegan
  // las páginas siguientes.
  await expect.poll(() => page.getByText("Lead recién creado").count(),
    { timeout: 20_000 }).toBeGreaterThan(0);
  expect(browserErrors).toEqual([]);
});

test("un refoco no descarta el «Cargar más» que se acaba de pedir", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 664 });
  const avanzar = await instalarReloj(page);
  const { browserErrors } = await fixture(page, 560);
  const cards = page.locator('[data-testid="crm-lead-card"]').filter({ visible: true });
  // La carga progresiva se corta en el tope del kanban y deja cursor.
  await expect.poll(() => cards.count(), { timeout: 60_000 }).toBe(510);
  const lecturas = await controlarLecturas(page);

  // Se pide la página siguiente y se retiene: queda una lectura de PRIMER
  // PLANO en vuelo.
  await lecturas.retener("todos");
  const masBoton = page.getByRole("button", { name: /cargar más/i });
  await expect(masBoton).toBeVisible();
  await masBoton.click();
  await page.waitForTimeout(400);

  // Fuera de la ventana del refresco de fondo, un refoco SÍ dispararía una
  // lectura silenciosa — y ésa no puede sustituir la petición del usuario.
  await avanzar(61_000);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForTimeout(400);
  await lecturas.soltar("todos");

  await expect.poll(() => cards.count(), { timeout: 30_000 }).toBe(540);
  expect(browserErrors).toEqual([]);
});

test("«Cargar más» que falla avisa y se puede reintentar", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 664 });
  const lecturas = await controlarLecturas(page, ["todos"]);
  const { browserErrors } = await fixture(page);
  const cards = page.locator('[data-testid="crm-lead-card"]').filter({ visible: true });
  const masBoton = page.getByRole("button", { name: /cargar más/i });
  await expect(masBoton).toBeVisible();
  await masBoton.click();
  await page.waitForTimeout(300);
  await lecturas.soltar("todos", true);

  await expect(page.getByText("No se pudo cargar el listado")).toBeVisible();
  // El botón sigue ahí: se puede reintentar y entonces sí llegan.
  await expect(masBoton).toBeVisible();
  await masBoton.click();
  await expect.poll(() => cards.count(), { timeout: 15_000 }).toBe(60);
  expect(browserErrors).toEqual([]);
});

/** Todos los enlaces que llegan al pipeline lo hacen a `/comercial/crm`, SIN
 *  query: el nav inferior (móvil), el nav de la cabecera (escritorio) y el
 *  «Volver al pipeline» de la ficha cuando no viene del listado. El origen lo
 *  tiene la caché del módulo, y la tupla se confirma —URL incluida— cuando la
 *  revalidación del montaje termina bien. Sin eso, el selector decía «Manual»
 *  con la URL pelada y una recarga traía los 60 leads. */
test("volver al pipeline sin query conserva el origen, y la recarga también", async ({ page }) => {
  const { leads, browserErrors } = await fixture(page);
  // Sólo por el registro de GETs (`__pedidas`).
  await controlarLecturas(page);
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });
  const enlace = (nombre: string) => enlaceDelShell(page, nombre);
  const pedidas = () => page.evaluate(() => (window as never as { __pedidas: string[] }).__pedidas);

  await filter.selectOption("manual");
  await coherente(page, "manual", 48);

  for (const [seccion, ruta] of [["Hoy", "hoy"], ["Calendario", "calendario"], ["Más", "mas"]] as const) {
    await enlace(seccion).click();
    await expect(page).toHaveURL(new RegExp(`/comercial/${ruta}$`));
    await page.evaluate(() => { (window as never as { __pedidas: string[] }).__pedidas.length = 0; });

    await enlace("Pipeline").click();
    await expect(page).toHaveURL(/\/comercial\/crm/);
    await expect(page.locator("#crm-pipeline")).toBeVisible();
    // Se espera el ÚLTIMO GET de la revalidación del montaje: es ahí donde la
    // tupla se confirma, y lo que se comprueba es lo que queda después.
    await expect.poll(async () => (await pedidas()).length, { timeout: 15_000 }).toBeGreaterThan(1);
    await page.waitForTimeout(800);
    // Una entrada por página pedida (48 filas son dos): lo que no puede haber
    // es ninguna de otro origen.
    const gets = await pedidas();
    expect({ seccion, gets }).toEqual({ seccion, gets: gets.map(() => "manual") });
    expect(gets.length).toBeGreaterThan(0);
    await coherente(page, "manual", 48);
  }

  // Entrar a un lead y volver con «Volver al pipeline» (que aquí sí vuelve por
  // historial, porque la ficha sabe que viene del listado).
  await leadLink(page, leads[25].id).click();
  await expect(page).toHaveURL(new RegExp(`/comercial/crm/${leads[25].id}$`));
  await returnToList(page).click();
  await expect(page.locator("#crm-pipeline")).toBeVisible();
  await coherente(page, "manual", 48);

  // Y una recarga: el filtro está en la URL, así que lo aplica el server.
  await page.reload();
  await expect(page.locator("#crm-pipeline")).toBeVisible();
  await coherente(page, "manual", 48);

  // Una entrada con `?origin=` explícito manda sobre cualquier caché.
  await page.goto("/comercial/crm?origin=import");
  await expect(page.locator("#crm-pipeline")).toBeVisible();
  await coherente(page, "import", 12);
  expect(browserErrors).toEqual([]);
});

/** Con más leads que el tope del kanban (500), «Cargar más» NO puede dejar al
 *  kanban sin avisar de los que faltan: el aviso se deriva de la lectura
 *  aplicada (¿quedó cursor?), no de una marca que cada camino apaga. */
test("tras «Cargar más» el kanban sigue avisando de los leads que faltan", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 664 });
  const { browserErrors } = await fixture(page, 560);
  const cards = page.locator('[data-testid="crm-lead-card"]').filter({ visible: true });
  // La carga progresiva se corta en el tope y deja cursor.
  await expect.poll(() => cards.count(), { timeout: 60_000 }).toBe(510);

  await page.getByRole("button", { name: /cargar más/i }).click();
  await expect.poll(() => cards.count(), { timeout: 30_000 }).toBe(540);

  // Al ampliar a escritorio quedan 20 leads sin traer: el kanban tiene que
  // decirlo.
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(onScreen(page.getByText("Mostrando los primeros 500 leads"))).toBeVisible();
  expect(browserErrors).toEqual([]);
});

/** Retiene SÓLO la ÚLTIMA página de la lectura de ese origen (la que lleva
 *  cursor) y, además, la retiene DESPUÉS de la red: al soltarla no queda
 *  ningún viaje pendiente, lo único que falta es aplicar. Es la receta del
 *  revisor, y es lo que hace que la respuesta caiga dentro de la ventana del
 *  `popstate`, con el pipeline saliente todavía montado. */
async function retenerLaUltimaPagina(page: Page, origin: string) {
  await page.evaluate(o => {
    const slot = window as unknown as { __soltarPagina?: () => void; __pedidas: string[]; __retenida?: boolean };
    slot.__pedidas ??= [];
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/crm/leads?")) {
        const params = new URL(url, location.href).searchParams;
        slot.__pedidas.push(params.get("origin") ?? "todos");
        if ((params.get("origin") ?? "") === o && params.get("cursor") && !slot.__retenida) {
          const respuesta = await original(input, init);
          // El CUERPO ya leído: al soltar no queda ni red ni parseo pendiente,
          // así que aplicar cae dentro de la ventana del `popstate`, con el
          // pipeline saliente todavía montado (receta del revisor, R9).
          await respuesta.clone().json();
          slot.__retenida = true;
          await new Promise<void>(resolve => { slot.__soltarPagina = resolve; });
          return respuesta;
        }
      }
      return original(input, init);
    };
  }, origin);
}

/** Apunta cada `replaceState` con la URL escrita y la pantalla en la que se
 *  escribió. Ninguna puede poner `origin=` fuera del pipeline. */
async function vigilarEscriturasDeUrl(page: Page) {
  await page.evaluate(() => {
    const slot = window as unknown as { __urls: string[] };
    slot.__urls = [];
    const original = history.replaceState.bind(history);
    history.replaceState = (data, unused, url) => {
      if (url) slot.__urls.push(new URL(String(url), location.href).pathname + new URL(String(url), location.href).search);
      return original(data, unused, url as string);
    };
  });
  return async () => {
    const urls = await page.evaluate(() => (window as never as { __urls: string[] }).__urls);
    return urls.filter(u => u.includes("origin=") && !u.startsWith("/comercial/crm?"));
  };
}

/** Deja la URL en otra pantalla con el pipeline TODAVÍA montado: es el estado
 *  en el que WebKit entrega una respuesta durante un `popstate` (lo que el
 *  revisor vio en la octava revisión). Como dispositivo de prueba es
 *  determinista en los tres motores, mientras que la ventana real sólo se
 *  abre en WebKit. */
const urlDeOtraPantalla = (page: Page, ruta: string) =>
  page.evaluate(r => { history.pushState(null, "", r); }, ruta);

/** Suelta la respuesta retenida DENTRO del `popstate`: ahí está el caso que
 *  importa, porque en WebKit la URL ya es la del destino mientras el pipeline
 *  saliente sigue montado. */
async function soltarDuranteElAtras(page: Page) {
  await page.evaluate(() => {
    const slot = window as unknown as { __soltarPagina?: () => void; __alVolver: string | null };
    slot.__alVolver = null;
    // EN CAPTURA: así corre antes que el manejador del router, con el pipeline
    // saliente todavía montado y la URL ya cambiada. Soltando en burbuja el
    // router ya había desmontado el listado y no se veía el defecto.
    window.addEventListener("popstate", () => {
      slot.__alVolver = `${location.pathname} montado=${!!document.getElementById("crm-pipeline")}`;
      slot.__soltarPagina?.();
    }, { capture: true, once: true });
  });
  await page.goBack();
}
/** Qué se vio en el instante del `popstate` (para el informe). */
const alVolver = (page: Page) =>
  page.evaluate(() => (window as never as { __alVolver: string | null }).__alVolver);

/** La marca de procedencia que deja ScrollerNavigationReset en la entrada del
 *  historial: es la que hace que «Volver al pipeline» vuelva ATRÁS (y con eso
 *  a la posición) en vez de empujar una entrada nueva. */
const pedidas = (page: Page) =>
  page.evaluate(() => (window as never as { __pedidas: string[] }).__pedidas);
/** Espera a que la lectura de ese origen haya SALIDO (y quedado retenida). */
const lecturaEnVuelo = async (page: Page, origin: string) =>
  expect.poll(() => pedidas(page), { timeout: 15_000 }).toContain(origin);
const procedencia = (page: Page) =>
  page.evaluate(() => (history.state as { mpScrollFrom?: string | null } | null)?.mpScrollFrom ?? null);

/** Ninguna respuesta escribe la URL. Se retiene la última página de la
 *  lectura del montaje y se deja la URL en otra pantalla con el pipeline
 *  todavía montado —el estado en el que WebKit entrega la respuesta durante un
 *  `popstate`—: antes, la respuesta le ponía `?origin=…` a esa otra pantalla y
 *  le borraba de paso la marca de procedencia del scroll (`replaceState` con
 *  estado nulo). */
test("una respuesta no escribe la URL de otra pantalla", async ({ page }) => {
  const { browserErrors } = await fixture(page);
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });
  await filter.selectOption("manual");
  await coherente(page, "manual", 48);

  // Al pipeline por la navegación del shell (sin query, con caché): se retiene
  // la última página de su revalidación.
  await enlaceDelShell(page, "Hoy").click();
  await expect(page).toHaveURL(/\/comercial\/hoy$/);
  await retenerLaUltimaPagina(page, "manual");
  await enlaceDelShell(page, "Pipeline").click();
  await expect(page.locator("#crm-pipeline")).toBeVisible();
  await lecturaEnVuelo(page, "manual");

  const malas = await vigilarEscriturasDeUrl(page);
  await urlDeOtraPantalla(page, "/comercial/hoy");
  await page.evaluate(() => (window as never as { __soltarPagina?: () => void }).__soltarPagina?.());
  await page.waitForTimeout(1500);

  expect(new URL(page.url()).pathname).toBe("/comercial/hoy");
  expect(new URL(page.url()).search).toBe("");
  expect(await malas()).toEqual([]);
  expect(browserErrors).toEqual([]);
});

test("una respuesta que llega durante el atrás no toca la URL de la ficha", async ({ page }) => {
  const { leads, browserErrors } = await fixture(page);
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });
  await filter.selectOption("manual");
  await coherente(page, "manual", 48);

  // Bajar y entrar a una ficha: esa entrada queda con la procedencia puesta.
  const card = leadLink(page, leads[45].id);
  await card.evaluate(element => element.scrollIntoView({ block: "center" }));
  const topAlClic = await medirEnElClic(page);
  await card.click();
  const alClic = await topAlClic();
  expect(alClic.scroll).toBeGreaterThan(300);
  await expect(page).toHaveURL(new RegExp(`/comercial/crm/${leads[45].id}$`));
  expect(await procedencia(page)).toBe("/comercial/crm");

  // Desde la ficha al pipeline por la navegación del shell: sin query y con
  // caché. Su lectura queda retenida.
  await retenerLaUltimaPagina(page, "manual");
  await enlaceDelShell(page, "Pipeline").click();
  await expect(page.locator("#crm-pipeline")).toBeVisible();
  await lecturaEnVuelo(page, "manual");

  // Atrás a la ficha, liberando la respuesta en el propio `popstate`.
  const malas = await vigilarEscriturasDeUrl(page);
  await soltarDuranteElAtras(page);
  await expect(page).toHaveURL(new RegExp(`/comercial/crm/${leads[45].id}$`));
  await page.waitForTimeout(1500);

  // Ninguna respuesta escribe la URL: la ficha queda intacta, conserva su
  // procedencia y «Volver al pipeline» vuelve a la posición de antes.
  expect(new URL(page.url()).search).toBe("");
  expect(await malas()).toEqual([]);
  expect(await procedencia(page)).toBe("/comercial/crm");
  await returnToList(page).click();
  await expect(page.locator("#crm-pipeline")).toBeVisible();
  await expect.poll(async () =>
    Math.abs(await posicionDeLaTarjeta(page, leads[45].id) - alClic.tarjeta!)).toBeLessThanOrEqual(1);
  expect(browserErrors).toEqual([]);
});

test("una respuesta que llega durante el atrás no toca la URL de Hoy", async ({ page }) => {
  const { browserErrors } = await fixture(page);
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });
  await filter.selectOption("manual");
  await coherente(page, "manual", 48);

  await enlaceDelShell(page, "Hoy").click();
  await expect(page).toHaveURL(/\/comercial\/hoy$/);

  await retenerLaUltimaPagina(page, "manual");
  await enlaceDelShell(page, "Pipeline").click();
  await expect(page.locator("#crm-pipeline")).toBeVisible();
  await lecturaEnVuelo(page, "manual");

  const malas = await vigilarEscriturasDeUrl(page);
  await soltarDuranteElAtras(page);
  await expect(page).toHaveURL(/\/comercial\/hoy$/);
  await page.waitForTimeout(1500);
  expect(new URL(page.url()).search).toBe("");
  expect(await malas()).toEqual([]);
  expect(browserErrors).toEqual([]);
});

/** Un salto entre dos entradas del MISMO pathname no remonta nada: el estado
 *  en memoria se quedaba con el origen de la entrada de la que se salta. Manda
 *  la URL —se adopta y se lee—, y nadie la reescribe, tampoco el refresco de
 *  fondo pasada su ventana. */
test("history.go(-2) a una entrada con origen explícito la respeta", async ({ page }) => {
  const avanzar = await instalarReloj(page);
  const { browserErrors } = await fixture(page);
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });

  await filter.selectOption("import");
  await coherente(page, "import", 12);
  const entradaImport = page.url();
  expect(new URL(entradaImport).searchParams.get("origin")).toBe("import");

  await enlaceDelShell(page, "Hoy").click();
  await expect(page).toHaveURL(/\/comercial\/hoy$/);
  await enlaceDelShell(page, "Pipeline").click();
  await expect(page.locator("#crm-pipeline")).toBeVisible();
  await filter.selectOption("manual");
  await coherente(page, "manual", 48);

  // Dos atrás de golpe: el destino es la entrada de Importado.
  await page.evaluate(() => history.go(-2));
  await expect(page).toHaveURL(entradaImport);
  await coherente(page, "import", 12);

  // Y el refresco de fondo, pasada su ventana, tampoco reescribe la entrada.
  await avanzar(61_000);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForTimeout(1500);
  await coherente(page, "import", 12);
  expect(page.url()).toBe(entradaImport);
  expect(browserErrors).toEqual([]);
});

/** El único punto donde una respuesta puede tocar la URL es deshacer la
 *  propia escritura tras un fallo, y sólo si la ventana sigue en el pipeline
 *  con el valor que falló. Estando ya en otra pantalla, no se toca. */
test("el fallo de la última lectura no toca la URL de la pantalla en la que estás", async ({ page }) => {
  const { leads, browserErrors } = await fixture(page);
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });

  await leadLink(page, leads[45].id).click();
  await expect(page).toHaveURL(new RegExp(`/comercial/crm/${leads[45].id}$`));
  const lecturas = await controlarLecturas(page);
  await enlaceDelShell(page, "Pipeline").click();
  await expect(page.locator("#crm-pipeline")).toBeVisible();

  // Se elige un origen (la URL lo dice ya) y su lectura queda retenida.
  await lecturas.retener("import");
  await filter.selectOption("import");
  await lecturaEnVuelo(page, "import");

  // Atrás a la ficha y la lectura FALLA durante el `popstate`.
  await page.evaluate(() => {
    window.addEventListener("popstate", () => {
      void (window as never as { __soltar: (o: string, f?: boolean) => Promise<void> }).__soltar("import", true);
    }, { once: true });
  });
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/comercial/crm/${leads[45].id}$`));
  await page.waitForTimeout(1500);

  expect(new URL(page.url()).search).toBe("");
  expect(await procedencia(page)).toBe("/comercial/crm");
  expect(browserErrors).toEqual([]);
});

/** Un fallo (503) de la lectura de un origen NO puede reescribir la entrada
 *  del historial en la que está el comercial. Dos variantes: el origen lo
 *  adoptó la propia vuelta atrás, y el origen lo eligió en la entrada de la
 *  que se salta. En las dos, la URL histórica se conserva y una recarga
 *  —con el servicio ya sano— trae las filas de ESE origen. */
for (const variante of ["origen adoptado", "origen elegido en la otra entrada"] as const) {
  test(`un fallo al volver atrás no reescribe la entrada del historial (${variante})`, async ({ page }) => {
    const { browserErrors } = await fixture(page);
    const filter = page.getByRole("combobox", { name: "Origen", exact: true });

    // Primera entrada: Importado.
    await filter.selectOption("import");
    await coherente(page, "import", 12);
    const entradaImport = page.url();

    // Segunda entrada del pipeline (por Hoy): Manual.
    await enlaceDelShell(page, "Hoy").click();
    await expect(page).toHaveURL(/\/comercial\/hoy$/);
    await enlaceDelShell(page, "Pipeline").click();
    await expect(page.locator("#crm-pipeline")).toBeVisible();
    await filter.selectOption("manual");
    await coherente(page, "manual", 48);

    const lecturas = await controlarLecturas(page);
    await lecturas.retener("import");
    if (variante === "origen elegido en la otra entrada") {
      // Se elige Importado AQUÍ y su lectura queda retenida.
      await filter.selectOption("import");
      await expect.poll(() => pedidas(page)).toContain("import");
    }

    // Dos atrás: a la entrada de Importado. (En la variante adoptada, es la
    // propia vuelta la que pide ese origen.)
    await page.evaluate(() => history.go(-2));
    await expect(page).toHaveURL(entradaImport);
    await expect.poll(() => pedidas(page)).toContain("import");
    await page.waitForTimeout(350);

    // Y ahí falla.
    await lecturas.soltar("import", true);
    await expect(bloqueDeError(page)).toBeVisible();
    await page.waitForTimeout(650);

    // La entrada del historial sigue siendo la suya...
    expect(page.url()).toBe(entradaImport);
    await expect(filter).toHaveValue("import");
    // ...y al recargar, con el servicio sano, están sus 12 importados.
    await page.reload();
    await expect(page.locator("#crm-pipeline")).toBeVisible();
    await coherente(page, "import", 12);
    expect(browserErrors).toEqual([]);
  });
}

/** Dos elecciones seguidas: una lectura por elección y ninguna de más. La
 *  escritura propia de la URL no es una navegación y no puede hacer que el
 *  listado vuelva a pedir lo que ya pidió. */
test("elecciones rápidas: una lectura por elección, ocho veces", async ({ page }) => {
  const { browserErrors } = await fixture(page);
  await controlarLecturas(page);
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });
  const filas = { manual: 48, import: 12 } as const;

  for (let vuelta = 0; vuelta < 8; vuelta++) {
    const [primero, segundo] = vuelta % 2 === 0
      ? (["manual", "import"] as const)
      : (["import", "manual"] as const);
    await page.evaluate(() => { (window as never as { __primeras: string[] }).__primeras.length = 0; });
    // Dos gestos seguidos, cada uno con su render: es ahí donde el efecto que
    // vigilaba la URL veía la reescritura del router y pedía de más.
    await filter.selectOption(primero);
    await filter.selectOption(segundo);
    await coherente(page, segundo, filas[segundo]);
    // Sin la revalidación del montaje, que no lleva origen y puede caer en
    // medio de la primera vuelta (y es justo con ella en vuelo cuando el
    // router reescribía la URL y aparecía la lectura de más).
    const lecturas = (await page.evaluate(() => (window as never as { __primeras: string[] }).__primeras))
      .filter(origen => origen !== "todos");
    expect({ vuelta, lecturas }).toEqual({ vuelta, lecturas: [primero, segundo] });
  }
  expect(browserErrors).toEqual([]);
});

/** El enlace «Pipeline» del shell estando YA en el pipeline: lleva a
 *  `/comercial/crm` sin query y sin remontar nada, así que es una navegación
 *  como cualquier otra y manda la URL — el pedido pasa a «Todos» y se lee. No
 *  dispara `popstate` ni cambia el payload del server, por eso se reconcilia
 *  al asentarse la query. */
test("el enlace «Pipeline» del shell, ya en el pipeline, deja de filtrar", async ({ page }) => {
  const { browserErrors } = await fixture(page);
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });
  await filter.selectOption("manual");
  await coherente(page, "manual", 48);

  await enlaceDelShell(page, "Pipeline").click();
  await expect(page).toHaveURL(/\/comercial\/crm$/);
  // Antes de recargar: URL, selector y filas, los tres en «Todos».
  await coherente(page, "", 60);

  // Y lo que diga la URL es lo que trae una recarga.
  await page.reload();
  await expect(page.locator("#crm-pipeline")).toBeVisible();
  await coherente(page, "", 60);
  expect(browserErrors).toEqual([]);
});

test("el enlace «Pipeline» del shell sin filtro puesto no relee de más", async ({ page }) => {
  const { browserErrors } = await fixture(page);
  await controlarLecturas(page);
  await coherente(page, "", 60);
  await page.waitForTimeout(1500); // que la revalidación del montaje termine
  await page.evaluate(() => { (window as never as { __primeras: string[] }).__primeras.length = 0; });

  await enlaceDelShell(page, "Pipeline").click();
  await expect(page).toHaveURL(/\/comercial\/crm$/);
  await page.waitForTimeout(1500);

  // Nada que adoptar: la URL dice lo mismo que ya estaba pedido.
  expect(await page.evaluate(() => (window as never as { __primeras: string[] }).__primeras)).toEqual([]);
  await coherente(page, "", 60);
  expect(browserErrors).toEqual([]);
});

/** El «Volver al pipeline» que EMPUJA (una ficha que no sabe que viene del
 *  listado) sí remonta el listado, y entonces la caché lo siembra y el montaje
 *  le devuelve su `?origin=` a la URL: el filtro se conserva. Es el otro lado
 *  de la regla —manda la URL en una navegación, y la caché siembra un montaje
 *  nuevo—, y por eso las dos pruebas van juntas. */
test("«Volver al pipeline» por push conserva el filtro", async ({ page }) => {
  const { leads, browserErrors } = await fixture(page);
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });
  await filter.selectOption("manual");
  await coherente(page, "manual", 48);

  await leadLink(page, leads[25].id).click();
  await expect(page).toHaveURL(new RegExp(`/comercial/crm/${leads[25].id}$`));
  // Se le borra la procedencia, como si hubiera llegado desde otra pantalla:
  // así el enlace empuja en vez de volver atrás.
  await page.evaluate(() => history.replaceState({ ...history.state, mpScrollFrom: null }, ""));
  await returnToList(page).click();
  await expect(page.locator("#crm-pipeline")).toBeVisible();

  await coherente(page, "manual", 48);
  await page.reload();
  await expect(page.locator("#crm-pipeline")).toBeVisible();
  await coherente(page, "manual", 48);
  expect(browserErrors).toEqual([]);
});

/** Al volver a un listado cuyas filas no sirven (son de otro origen) no hay
 *  nada aplicado: si la lectura de la vuelta falla, eso es un error del
 *  listado con su «Reintentar», no un «no hay leads en este filtro». */
test("un fallo al volver no se confunde con «no hay leads»", async ({ page }) => {
  const { leads, browserErrors } = await fixture(page);
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });
  const cards = page.locator('[data-testid="crm-lead-card"]').filter({ visible: true });
  const lecturas = await controlarLecturas(page);

  // Se elige Manual y, sin esperar sus filas, se entra a una tarjeta.
  await lecturas.retener("manual");
  await filter.selectOption("manual");
  await expect(page).toHaveURL(/origin=manual/);
  await leadLink(page, leads[25].id).click();
  await expect(page).toHaveURL(new RegExp(`/comercial/crm/${leads[25].id}$`));

  // Al volver, la lectura de Manual falla.
  await returnToList(page).click();
  await expect(page.locator("#crm-pipeline")).toBeVisible();
  await lecturas.soltar("manual", true);

  await expect(bloqueDeError(page)).toBeVisible();
  await expect(page.getByText("No hay leads en este filtro")).toHaveCount(0);
  await expect(filter).toHaveValue("manual");
  await expect(page).toHaveURL(/origin=manual/);
  await expect.poll(() => cards.count()).toBe(0);
  // Un solo anuncio, y el indicador apagado: la petición ya terminó.
  expect(await page.getByText("No se pudo cargar el listado").count()).toBe(1);
  await expect(filter).not.toHaveAttribute("aria-busy", "true");

  // Y el botón trae las 48.
  await reintentar(page).click();
  await coherente(page, "manual", 48);
  expect(browserErrors).toEqual([]);
});

/** Dos fallos seguidos no pueden esconder filas válidas: volver a elegir el
 *  origen que SÍ está en pantalla sale del error en el acto, aunque su
 *  relectura también falle. */
test("volver al origen aplicado tras dos fallos muestra sus filas", async ({ page }) => {
  const { browserErrors } = await fixture(page);
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });
  const cards = page.locator('[data-testid="crm-lead-card"]').filter({ visible: true });
  await filter.selectOption("manual");
  await coherente(page, "manual", 48);
  const lecturas = await controlarLecturas(page);

  // Importado falla: el listado queda en error.
  await lecturas.retener("import");
  await filter.selectOption("import");
  await page.waitForTimeout(250);
  await lecturas.soltar("import", true);
  await expect(bloqueDeError(page)).toBeVisible();

  // Se vuelve a Manual y su relectura TAMBIÉN falla: aun así, las 48 que
  // siguen en memoria son suyas y se ven.
  await lecturas.retener("manual");
  await filter.selectOption("manual");
  await page.waitForTimeout(250);
  await lecturas.soltar("manual", true);
  await page.waitForTimeout(800);

  await expect(filter).toHaveValue("manual");
  await expect(page).toHaveURL(/origin=manual/);
  await expect(bloqueDeError(page)).toHaveCount(0);
  await expect.poll(() => cards.count()).toBe(48);
  expect(browserErrors).toEqual([]);
});

/** En error no se enseñan contadores ni paginación del filtro anterior. */
test("en error no quedan contadores ni «Cargar más» del filtro anterior", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 664 });
  const { browserErrors } = await fixture(page, 560);
  const cards = page.locator('[data-testid="crm-lead-card"]').filter({ visible: true });
  const masBoton = page.getByRole("button", { name: /cargar más/i });
  const chipNuevo = page.getByRole("button", { name: /^Nuevo\s+\d+$/ });
  await expect.poll(() => cards.count(), { timeout: 60_000 }).toBe(510);
  await expect(masBoton).toBeVisible();
  await expect(chipNuevo).toHaveText(/560/);

  const lecturas = await controlarLecturas(page);
  await lecturas.retener("import");
  await page.getByRole("combobox", { name: "Origen", exact: true }).selectOption("import");
  await page.waitForTimeout(250);
  await lecturas.soltar("import", true);

  await expect(bloqueDeError(page)).toBeVisible();
  await expect.poll(() => cards.count()).toBe(0);
  await expect(masBoton).toHaveCount(0);
  await expect(chipNuevo).toHaveText(/^Nuevo\s*0$/);
  expect(browserErrors).toEqual([]);
});

/** Una vez que el listado entró en error para un origen, las filas del origen
 *  anterior siguen OCULTAS durante toda la recuperación: el reintento a mano,
 *  el refoco de fondo o una búsqueda tecleada desde el error. Si no, al
 *  refocar reaparecían las 48 manuales debajo de «Importado» —clicables, con
 *  sus botones de WhatsApp y Llamar— hasta que llegaban los 12. */
for (const comoSeReintenta of ["refoco", "búsqueda", "botón Reintentar"] as const) {
  test(`tras un fallo de origen, la recuperación por ${comoSeReintenta} no devuelve las filas de antes`, async ({ page }) => {
    const avanzar = await instalarReloj(page);
    const { leads, browserErrors } = await fixture(page);
    const filter = page.getByRole("combobox", { name: "Origen", exact: true });
    const cards = page.locator('[data-testid="crm-lead-card"]').filter({ visible: true });
    const cargando = page.locator('[data-testid="crm-cargando"]').filter({ visible: true });
    const importado = leads.filter((_lead, i) => esImportado(i))[0];

    await filter.selectOption("manual");
    await coherente(page, "manual", 48);
    const lecturas = await controlarLecturas(page);

    // Importado falla: error con «Reintentar» y cero tarjetas.
    await lecturas.retener("import");
    await filter.selectOption("import");
    await page.waitForTimeout(250);
    await lecturas.soltar("import", true);
    await expect(bloqueDeError(page)).toBeVisible();
    await expect.poll(() => cards.count()).toBe(0);

    // Se retiene la respuesta del reintento y se dispara la recuperación.
    await lecturas.retener("import");
    await page.evaluate(() => { (window as never as { __pedidas: string[] }).__pedidas.length = 0; });
    if (comoSeReintenta === "refoco") {
      await avanzar(61_000);
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    } else if (comoSeReintenta === "búsqueda") {
      await page.getByRole("searchbox").fill(importado.name);
    } else {
      await reintentar(page).click();
    }
    await expect.poll(() => pedidas(page), { timeout: 15_000 }).toContain("import");

    // CON la lectura en vuelo: ni una tarjeta del origen anterior, ni visible
    // ni clicable, y el indicador de carga a la vista (en móvil es el de la
    // lista; en escritorio, el del kanban).
    await expect.poll(() => cards.count()).toBe(0);
    expect(await page.locator('a[href^="/comercial/crm/"]').filter({ visible: true }).count()).toBe(0);
    await expect(cargando).toHaveCount(1);
    await expect(filter).toHaveValue("import");
    await expect(page).toHaveURL(/origin=import/);

    // Y al llegar, los importados.
    await lecturas.soltar("import");
    await coherente(page, "import", comoSeReintenta === "búsqueda" ? 1 : 12);
    expect(browserErrors).toEqual([]);
  });
}

/** La regla es general, no el caso: desde que falla una lectura de un origen
 *  distinto del aplicado, las filas aplicadas quedan ocultas y SIGUEN ocultas
 *  pase lo que pase —más fallos, de ese origen o de otros, y elegir un tercer
 *  origen— hasta que llegue una respuesta válida o el origen pedido vuelva a
 *  ser el aplicado. Con un solo registro de «qué tupla falló», el segundo
 *  fallo borraba al primero y las 48 manuales volvían a pantalla debajo de
 *  «Importado», clicables. */
for (const camino of ["vuelve a Importado", "pasa a Apollo"] as const) {
  test(`tras un fallo de origen las filas de antes siguen ocultas pase lo que pase (${camino})`, async ({ page }) => {
    const { browserErrors } = await fixture(page);
    const filter = page.getByRole("combobox", { name: "Origen", exact: true });
    const cards = page.locator('[data-testid="crm-lead-card"]').filter({ visible: true });
    const cargando = page.locator('[data-testid="crm-cargando"]').filter({ visible: true });

    await filter.selectOption("manual");
    await coherente(page, "manual", 48);
    const lecturas = await controlarLecturas(page);

    // Importado falla.
    await lecturas.retener("import");
    await filter.selectOption("import");
    await page.waitForTimeout(250);
    await lecturas.soltar("import", true);
    await expect(bloqueDeError(page)).toBeVisible();

    if (camino === "vuelve a Importado") {
      // Apollo falla también: el registro del fallo de Importado no puede
      // perderse por el camino.
      await lecturas.retener("apollo");
      await filter.selectOption("apollo");
      await page.waitForTimeout(250);
      await lecturas.soltar("apollo", true);
      await expect(bloqueDeError(page)).toBeVisible();
      await expect.poll(() => cards.count()).toBe(0);
    }

    // Y ahora el paso siguiente, con su respuesta RETENIDA: volver a
    // Importado tras dos fallos, o pasar a un TERCER origen tras uno.
    const destino = camino === "vuelve a Importado" ? "import" : "apollo";
    await lecturas.retener(destino);
    await page.evaluate(() => { (window as never as { __pedidas: string[] }).__pedidas.length = 0; });
    await filter.selectOption(destino);
    await expect.poll(() => pedidas(page), { timeout: 15_000 }).toContain(destino);

    // Ni una tarjeta del origen anterior, ni visible ni clicable.
    await expect.poll(() => cards.count()).toBe(0);
    expect(await page.locator('a[href^="/comercial/crm/"]').filter({ visible: true }).count()).toBe(0);
    await expect(cargando).toHaveCount(1);
    await expect(filter).toHaveValue(destino);

    // Y al llegar, lo que toque: los 12 importados, o el vacío de Apollo.
    await lecturas.soltar(destino);
    await coherente(page, destino, destino === "import" ? 12 : 0);
    if (destino === "apollo") {
      // Respuesta válida y vacía: AHORA sí se puede decir que no hay leads.
      await expect(onScreen(page.getByText("No hay leads en este filtro"))).toBeVisible();
    }
    expect(browserErrors).toEqual([]);
  });
}

/** «Todos» vive en la URL como ausencia de query, igual que en main. Una
 *  entrada YA VISITADA sin query significa Todos y nadie puede escribirle el
 *  origen de la caché: la caché aún tiene el último origen con filas válidas
 *  (Manual), y escribirlo al volver de una ficha se llevaba por delante la
 *  elección del comercial. */
test("elegir Todos y volver de una ficha conserva Todos", async ({ page }) => {
  const { leads, browserErrors } = await fixture(page);
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });
  await filter.selectOption("manual");
  await coherente(page, "manual", 48);

  // Se elige Todos y su respuesta tarda: mientras llega se siguen viendo las
  // 48 manuales, y se entra a una de ellas.
  const lecturas = await controlarLecturas(page);
  await lecturas.retener("todos");
  await filter.selectOption("");
  await expect(page).not.toHaveURL(/origin=/);
  await leadLink(page, leads[25].id).click();
  await expect(page).toHaveURL(new RegExp(`/comercial/crm/${leads[25].id}$`));

  await returnToList(page).click();
  await expect(page.locator("#crm-pipeline")).toBeVisible();
  await lecturas.soltar("todos");

  // Al volver: Todos, sin query y con los 60.
  await coherente(page, "", 60);
  await page.reload();
  await expect(page.locator("#crm-pipeline")).toBeVisible();
  await coherente(page, "", 60);
  expect(browserErrors).toEqual([]);
});

test("elegir Todos, que falle y volver atrás conserva Todos", async ({ page }) => {
  const { browserErrors } = await fixture(page);
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });
  await filter.selectOption("manual");
  await coherente(page, "manual", 48);

  // La lectura de Todos falla: error con «Reintentar».
  const lecturas = await controlarLecturas(page);
  await lecturas.retener("todos");
  await filter.selectOption("");
  await page.waitForTimeout(250);
  await lecturas.soltar("todos", true);
  await expect(bloqueDeError(page)).toBeVisible();
  await expect(page).not.toHaveURL(/origin=/);

  // Recargar desde el error ya daba Todos, y tiene que seguir dándolo.
  await page.reload();
  await expect(page.locator("#crm-pipeline")).toBeVisible();
  await coherente(page, "", 60);

  // Y el camino largo: Hoy, Atrás y recargar.
  await filter.selectOption("manual");
  await coherente(page, "manual", 48);
  const lecturas2 = await controlarLecturas(page);
  await lecturas2.retener("todos");
  await filter.selectOption("");
  await page.waitForTimeout(250);
  await lecturas2.soltar("todos", true);
  await expect(bloqueDeError(page)).toBeVisible();

  await enlaceDelShell(page, "Hoy").click();
  await expect(page).toHaveURL(/\/comercial\/hoy$/);
  await page.goBack();
  await expect(page.locator("#crm-pipeline")).toBeVisible();
  await coherente(page, "", 60);
  await page.reload();
  await expect(page.locator("#crm-pipeline")).toBeVisible();
  await coherente(page, "", 60);
  expect(browserErrors).toEqual([]);
});

/** Y lo mismo saltando a una entrada sin query desde más adelante: la caché
 *  tiene Manual (lo último elegido en otra entrada), pero esta entrada ya se
 *  había visitado sin query, así que es Todos. Y la entrada con `?origin=`
 *  explícito sigue mandando la suya. */
test("atrás a una entrada sin query tras elegir Manual en otra conserva Todos", async ({ page }) => {
  const { leads, browserErrors } = await fixture(page);
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });
  await coherente(page, "", 60);
  const entradaTodos = page.url();

  // Una ficha, y desde ella al pipeline por el shell: entrada NUEVA.
  await leadLink(page, leads[25].id).click();
  await expect(page).toHaveURL(new RegExp(`/comercial/crm/${leads[25].id}$`));
  await enlaceDelShell(page, "Pipeline").click();
  await expect(page.locator("#crm-pipeline")).toBeVisible();
  await filter.selectOption("manual");
  await coherente(page, "manual", 48);
  const entradaManual = page.url();

  // Otra ficha y tres atrás: se aterriza en la entrada de Todos, remontando.
  await leadLink(page, leads[25].id).click();
  await expect(page).toHaveURL(new RegExp(`/comercial/crm/${leads[25].id}$`));
  await page.evaluate(() => history.go(-3));
  await expect(page).toHaveURL(entradaTodos);
  await coherente(page, "", 60);

  // Y adelante, la entrada con `?origin=manual` sigue siendo suya.
  await page.evaluate(() => history.go(2));
  await expect(page).toHaveURL(entradaManual);
  await coherente(page, "manual", 48);
  expect(browserErrors).toEqual([]);
});

/** Demora las navegaciones del router (sus payloads `_rsc`): así hay tiempo de
 *  pulsar otra cosa antes de que la pantalla de destino monte. */
async function navegacionesLentas(page: Page, ms: number) {
  await page.evaluate(demora => {
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const cabeceras = (init?.headers ?? {}) as Record<string, string>;
      const esPayload = url.includes("_rsc") || "RSC" in cabeceras || "rsc" in cabeceras;
      const respuesta = await original(input, init);
      if (esPayload) await new Promise(listo => setTimeout(listo, demora));
      return respuesta;
    };
  }, ms);
}

/** Un Atrás que no llega a confirmarse —el comercial pulsa otra cosa antes de
 *  que el listado monte— no puede contaminar el push siguiente: la señal de
 *  «vinimos por historial» pertenece a UNA navegación, la que se confirma.
 *  Antes se quedaba puesta y el enlace del shell abría en Todos, perdiendo el
 *  filtro recordado. */
for (const demora of [0, 150, 700] as const) {
  test(`un Atrás interrumpido a los ${demora} ms no pierde el filtro recordado`, async ({ page }) => {
    const { browserErrors } = await fixture(page);
    const filter = page.getByRole("combobox", { name: "Origen", exact: true });
    await filter.selectOption("manual");
    await coherente(page, "manual", 48);

    await navegacionesLentas(page, 550);
    await enlaceDelShell(page, "Hoy").click();
    await expect(page).toHaveURL(/\/comercial\/hoy$/);

    // Atrás (su destino es la entrada con `?origin=manual`) y, antes de que
    // monte, dos clics del shell.
    await page.evaluate(() => history.back());
    if (demora) await page.waitForTimeout(demora);
    await enlaceDelShell(page, "Calendario").click();
    await expect(page).toHaveURL(/\/comercial\/calendario$/);
    await enlaceDelShell(page, "Pipeline").click();
    await expect(page.locator("#crm-pipeline")).toBeVisible();

    // El push recupera el filtro de la caché y se lo devuelve a la URL.
    await coherente(page, "manual", 48);
    await page.reload();
    await expect(page.locator("#crm-pipeline")).toBeVisible();
    await coherente(page, "manual", 48);
    expect(browserErrors).toEqual([]);
  });
}

/** Cruzar a Administración y volver: el `popstate` de regreso llega con el
 *  layout comercial desmontado, así que la marca la tiene que poner un
 *  listener de módulo. Si no, la vuelta se lee como push y la caché impone el
 *  último filtro con filas válidas sobre la entrada de «Todos». */
test("volver del área de Administración a la entrada de Todos conserva Todos", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { browserErrors } = await fixture(page);
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });
  await coherente(page, "", 60);
  const entradaTodos = page.url();

  // Pipeline (Todos) → Admin → de vuelta al área comercial por su menú.
  await onScreen(page.getByRole("link", { name: "Admin", exact: true })).click();
  // /admin redirige a su primera pantalla.
  await expect(page).toHaveURL(/\/admin\//);
  await page.locator('a[href="/comercial"]').filter({ visible: true }).first().click();
  await expect(page).toHaveURL(/\/comercial$/);

  // Pipeline otra vez (entrada nueva) y se elige Manual.
  await enlaceDelShell(page, "Pipeline").click();
  await expect(page.locator("#crm-pipeline")).toBeVisible();
  await filter.selectOption("manual");
  await coherente(page, "manual", 48);

  // Atrás hasta Administración y una vez más, hasta la entrada original.
  await page.goBack();
  await expect(page).toHaveURL(/\/comercial$/);
  await page.goBack();
  await expect(page).toHaveURL(/\/admin\//);
  await page.goBack();
  await expect(page).toHaveURL(entradaTodos);

  await coherente(page, "", 60);
  expect(browserErrors).toEqual([]);
});

test("un solo Atrás desde Administración tras un Todos que falló conserva Todos", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { browserErrors } = await fixture(page);
  const filter = page.getByRole("combobox", { name: "Origen", exact: true });
  await filter.selectOption("manual");
  await coherente(page, "manual", 48);

  // Se elige Todos y su lectura falla: error, con la caché todavía en Manual.
  const lecturas = await controlarLecturas(page);
  await lecturas.retener("todos");
  await filter.selectOption("");
  await page.waitForTimeout(250);
  await lecturas.soltar("todos", true);
  await expect(bloqueDeError(page)).toBeVisible();
  const entradaTodos = page.url();
  expect(new URL(entradaTodos).search).toBe("");

  await onScreen(page.getByRole("link", { name: "Admin", exact: true })).click();
  // /admin redirige a su primera pantalla.
  await expect(page).toHaveURL(/\/admin\//);
  await page.goBack();
  await expect(page).toHaveURL(entradaTodos);

  await coherente(page, "", 60);
  expect(browserErrors).toEqual([]);
});
