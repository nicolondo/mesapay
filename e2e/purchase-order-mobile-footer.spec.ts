import { test, expect, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";
import es from "../messages/es.json";

/**
 * «Nueva orden de compra» en el celular: el diálogo cubre toda la pantalla
 * y el pie queda pegado al borde de abajo, con el área segura dentro.
 *
 * El dueño reportó (2026-12-10) una franja del fondo de la página bajo el
 * pie en su iPhone con la app instalada: el diálogo fijaba su alto con
 * `100dvh`, que en ese modo mide menos que lo que iOS pinta. Un navegador
 * de escritorio no reproduce esa diferencia —ahí `dvh` y el viewport
 * coinciden—, así que lo que esta prueba sostiene es la geometría que el
 * arreglo garantiza en cualquier motor: el diálogo ocupa el viewport, nada
 * de la página asoma por debajo y el contenido del pie respeta el área
 * segura. El patrón en sí lo vigila `fullscreenDialog.test.ts`.
 */
const databaseUrl = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
test.skip(
  !["localhost", "127.0.0.1"].includes(databaseUrl.hostname) ||
    !/^\/mesapay_.*validation$/.test(databaseUrl.pathname) ||
    !/^http:\/\/localhost:/.test(process.env.PLAYWRIGHT_BASE_URL ?? ""),
  "Isolated local app and validation database required",
);
const db = new PrismaClient();
const t = es.opErp;
type Insets = { top: number; right: number; bottom: number; left: number };

async function setInsets(page: Page, insets: Insets) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets });
  // Si la emulación no se aplicara, la prueba pasaría sola con ceros.
  expect(
    await page.evaluate(() => {
      const probe = document.createElement("div");
      probe.style.cssText =
        "position:fixed;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)";
      document.body.append(probe);
      const s = getComputedStyle(probe);
      const m = {
        top: parseFloat(s.paddingTop),
        right: parseFloat(s.paddingRight),
        bottom: parseFloat(s.paddingBottom),
        left: parseFloat(s.paddingLeft),
      };
      probe.remove();
      return m;
    }),
  ).toEqual(insets);
}

async function setup(page: Page) {
  const token = randomUUID(), password = `Footer-${token}`;
  const headers = { "x-real-ip": `127.4.${parseInt(token.slice(0, 2), 16)}.${parseInt(token.slice(2, 4), 16)}` };
  await page.setExtraHTTPHeaders(headers);
  await page.route(/^https?:\/\//, (route) =>
    ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort(),
  );
  const restaurant = await db.restaurant.create({
    data: { name: "Compras móvil", slug: `oc-pie-${token}`, country: "CO", enabledModules: ["inventory", "purchasing"] },
  });
  const user = await db.user.create({
    data: { email: `oc-pie-${token}@example.test`, passwordHash: await bcrypt.hash(password, 4), role: "operator", restaurantId: restaurant.id },
  });
  const supplier = await db.supplier.create({ data: { restaurantId: restaurant.id, name: "Abarrotes del pie" } });
  const flour = await db.ingredient.create({ data: { restaurantId: restaurant.id, name: "Harina del pie", measureKind: "mass" } });
  const csrf = await (await page.request.get("/api/auth/csrf")).json();
  await page.request.post("/api/auth/callback/credentials", {
    headers: { ...headers, "X-Auth-Return-Redirect": "1" },
    form: { csrfToken: csrf.csrfToken, email: user.email, password, callbackUrl: `${process.env.PLAYWRIGHT_BASE_URL}/operator/compras` },
  });
  expect((await (await page.request.get("/api/auth/session")).json()).user.id).toBe(user.id);
  return {
    supplier,
    flour,
    cleanup: async () => {
      await db.auditEvent.deleteMany({ where: { restaurantId: restaurant.id } });
      await db.purchaseOrder.deleteMany({ where: { restaurantId: restaurant.id } });
      await db.ingredient.deleteMany({ where: { restaurantId: restaurant.id } });
      await db.supplier.deleteMany({ where: { restaurantId: restaurant.id } });
      await db.user.delete({ where: { id: user.id } });
      await db.restaurant.delete({ where: { id: restaurant.id } });
    },
  };
}

async function abrirFormulario(page: Page) {
  await page.goto("/operator/compras");
  await page.locator("#operator-content").getByRole("button", { name: t.newOrder, exact: true }).click();
  await expect(page.getByTestId("oc-footer")).toBeVisible();
}

/** Geometría del diálogo, del pie y de su contenido, en coordenadas de viewport. */
async function geometria(page: Page) {
  return page.evaluate(() => {
    const dialogo = document.querySelector("dialog[open]")!.getBoundingClientRect();
    const pie = document.querySelector('[data-testid="oc-footer"]')!.getBoundingClientRect();
    const boton = document.querySelector('[data-testid="oc-submit"]')!.getBoundingClientRect();
    const total = document.querySelector('[data-testid="oc-total"]')!.getBoundingClientRect();
    const cabecera = document.querySelector('[data-testid="oc-form"] > header')!.getBoundingClientRect();
    const ultimaFila = document.elementFromPoint(Math.round(innerWidth / 2), innerHeight - 1);
    return {
      viewport: { w: innerWidth, h: innerHeight },
      dialogo: { top: dialogo.top, bottom: dialogo.bottom, left: dialogo.left, right: dialogo.right },
      pie: { top: pie.top, bottom: pie.bottom, height: pie.height, left: pie.left, right: pie.right },
      cabecera: { left: cabecera.left, right: cabecera.right },
      boton: { top: boton.top, bottom: boton.bottom, left: boton.left, right: boton.right, height: boton.height },
      total: { left: total.left, bottom: total.bottom },
      // Qué hay pintado en la última fila de píxeles: si el diálogo se
      // queda corto, ahí aparece el fondo de la página.
      ultimaFilaEnDialogo: !!ultimaFila?.closest("dialog[open]"),
    };
  });
}

const portrait: Insets = { top: 59, right: 0, bottom: 34, left: 0 };
const landscape: Insets = { top: 0, right: 44, bottom: 21, left: 44 };

test("celular: el diálogo cubre la pantalla y el pie se pega al borde", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "la emulación de áreas seguras es de CDP");
  test.setTimeout(90_000);
  const f = await setup(page);
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/operator/compras");
    await setInsets(page, portrait);
    await abrirFormulario(page);

    const g = await geometria(page);
    // 1. Nada de la página por debajo: el diálogo llega al último píxel.
    expect(g.dialogo.top).toBe(0);
    expect(g.dialogo.bottom).toBeCloseTo(g.viewport.h, 0);
    expect(g.dialogo.left).toBe(0);
    expect(g.dialogo.right).toBeCloseTo(g.viewport.w, 0);
    expect(g.ultimaFilaEnDialogo, "la última fila de píxeles no es del diálogo").toBe(true);
    // 2. El pie termina en el borde: su fondo cubre el área segura…
    expect(g.pie.bottom).toBeCloseTo(g.viewport.h, 0);
    // …y el contenido queda por encima del indicador de inicio.
    expect(g.boton.bottom).toBeLessThanOrEqual(g.viewport.h - portrait.bottom + 1);
    // 3. Alto táctil del botón principal.
    expect(g.boton.height).toBeGreaterThanOrEqual(44);

    // Con el desglose abierto el pie crece hacia arriba, no hacia abajo.
    await page.getByRole("button", { name: new RegExp(`^${t.orderTotalLabel}`) }).click();
    await expect(page.locator("#oc-mobile-breakdown")).toBeVisible();
    const abierto = await geometria(page);
    expect(abierto.pie.bottom).toBeCloseTo(abierto.viewport.h, 0);
    expect(abierto.pie.height).toBeGreaterThan(g.pie.height);
    expect(abierto.boton.bottom).toBeLessThanOrEqual(abierto.viewport.h - portrait.bottom + 1);
  } finally {
    await f.cleanup();
  }
});

test("celular: el fondo del documento acompaña al diálogo (resguardo de iOS)", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "la emulación de áreas seguras y de display-mode es de CDP");
  test.setTimeout(90_000);
  const f = await setup(page);
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/operator/compras");
    await setInsets(page, portrait);
    await abrirFormulario(page);

    // Si el navegador deja pantalla por debajo de lo que pinta como fijo
    // —la franja del iPhone instalado—, lo que se ve ahí es el fondo del
    // documento. Con el diálogo abierto ese fondo es su misma superficie.
    const superficie = await page.evaluate(() => {
      const html = getComputedStyle(document.documentElement).backgroundColor;
      const pie = getComputedStyle(document.querySelector('[data-testid="oc-footer"]')!).backgroundColor;
      return { html, pie };
    });
    expect(superficie.html).toBe(superficie.pie);

    // Y la regla que estira el diálogo en la app instalada viaja en la
    // hoja servida. `display-mode` no se puede emular desde CDP, así que
    // lo que se comprueba acá es que la regla llega al navegador y el
    // motor la entiende; el efecto sólo se ve en un iPhone instalado.
    const instalada = await page.evaluate(() =>
      [...document.styleSheets].some((hoja) => {
        try {
          return [...hoja.cssRules].some(
            (r) =>
              r instanceof CSSMediaRule &&
              r.conditionText.includes("display-mode: standalone") &&
              [...r.cssRules].some(
                (x) => x instanceof CSSStyleRule && x.selectorText === ".mp-fullscreen" && x.style.bottom !== "",
              ),
          );
        } catch {
          return false;
        }
      }),
    );
    expect(instalada, "la compensación de standalone no llegó al navegador").toBe(true);
  } finally {
    await f.cleanup();
  }
});

test("escritorio: el velo de fondo no cambia con el diálogo abierto", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "la emulación de áreas seguras es de CDP");
  test.setTimeout(90_000);
  const f = await setup(page);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/operator/compras");
    const antes = await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
    await abrirFormulario(page);
    const despues = await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
    // El resguardo del fondo es sólo para el celular: acá detrás está el
    // velo del diálogo y el fondo del documento no se toca.
    expect(despues).toBe(antes);
  } finally {
    await f.cleanup();
  }
});

test("celular en horizontal: el pie respeta el área segura lateral", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "la emulación de áreas seguras es de CDP");
  test.setTimeout(90_000);
  const f = await setup(page);
  try {
    await page.setViewportSize({ width: 844, height: 390 });
    await page.goto("/operator/compras");
    await setInsets(page, landscape);
    await abrirFormulario(page);

    const g = await geometria(page);
    expect(g.dialogo.bottom).toBeCloseTo(g.viewport.h, 0);
    expect(g.ultimaFilaEnDialogo).toBe(true);
    // El botón no se mete bajo el sensor ni bajo el borde curvo.
    expect(g.boton.right).toBeLessThanOrEqual(g.viewport.w - landscape.right + 1);
    expect(g.total.left).toBeGreaterThanOrEqual(landscape.left - 1);
    expect(g.boton.bottom).toBeLessThanOrEqual(g.viewport.h - landscape.bottom + 1);
    // El fondo y las líneas sí llegan de lado a lado: el relleno del área
    // segura va en el contenido, no en el contenedor del diálogo.
    expect(g.pie.left).toBe(0);
    expect(g.pie.right).toBeCloseTo(g.viewport.w, 0);
    expect(g.cabecera.left).toBe(0);
    expect(g.cabecera.right).toBeCloseTo(g.viewport.w, 0);
  } finally {
    await f.cleanup();
  }
});

test("escritorio: el diálogo sigue siendo una tarjeta centrada", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "la emulación de áreas seguras es de CDP");
  test.setTimeout(90_000);
  const f = await setup(page);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await abrirFormulario(page);
    const g = await geometria(page);
    // Margen a los cuatro lados: ni pantalla completa ni pegado a un borde.
    expect(g.dialogo.top).toBeGreaterThan(0);
    expect(g.dialogo.bottom).toBeLessThan(g.viewport.h);
    expect(g.dialogo.left).toBeGreaterThan(0);
    expect(g.dialogo.right).toBeLessThan(g.viewport.w);
    // El borde de 1 px de la tarjeta queda por debajo del pie.
    expect(g.dialogo.bottom - g.pie.bottom).toBeLessThanOrEqual(1.5);
  } finally {
    await f.cleanup();
  }
});

test.afterAll(() => db.$disconnect());
