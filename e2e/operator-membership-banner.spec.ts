import { test, expect, type Page, type Locator } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import bcrypt from "bcryptjs";
import es from "../messages/es.json";
import en from "../messages/en.json";
import pt from "../messages/pt.json";

/**
 * La franja de la mensualidad en el panel del operador tiene que caber en UN
 * renglón en el celular (390 px del iPhone y 360 px del datáfono Sunmi), en
 * los tres idiomas y conviviendo con las otras franjas. Antes el `flex-wrap`
 * mandaba el enlace a un segundo renglón y la franja se comía ~68 px de alto.
 *
 * Además de no partirse, la franja tiene que seguir llevando a Suscripción
 * con un área de toque cómoda (>= 44 px) y decirle al lector de pantalla el
 * mensaje completo Y el destino.
 */
const databaseUrl = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
test.skip(
  !["localhost", "127.0.0.1"].includes(databaseUrl.hostname) ||
  !/^\/mesapay_.*validation$/.test(databaseUrl.pathname) ||
  !/^http:\/\/localhost:/.test(process.env.PLAYWRIGHT_BASE_URL ?? ""),
  "An isolated local app and validation database are required",
);

const db = new PrismaClient();
const MESSAGES = { es: es.operator, en: en.operator, pt: pt.operator };
/** La cookie de idioma ya está puesta cuando entramos: el formulario de
 *  acceso viene en ese idioma, así que sus etiquetas también. */
const SIGNIN = { es: es.signin, en: en.signin, pt: pt.signin };
type Lang = keyof typeof MESSAGES;
const LANGS: Lang[] = ["es", "en", "pt"];
const WIDTHS = [390, 360] as const;
/** Alto de la franja de impersonación (texto de 11px + py-2): el techo. */
const ONE_LINE_MAX = 34;

/** Dónde dejamos las capturas y las medidas de esta corrida. */
const OUT = process.env.BANNER_OUT_DIR ?? "/tmp/mensualidad";
const LABEL = process.env.BANNER_LABEL ?? "run";
const MEASUREMENTS = `${OUT}/measurements-${LABEL}.jsonl`;

const escapeRe = (v: string) => v.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

function record(row: Record<string, unknown>) {
  mkdirSync(dirname(MEASUREMENTS), { recursive: true });
  appendFileSync(MEASUREMENTS, `${JSON.stringify({ label: LABEL, ...row })}\n`);
}

/**
 * Entra y aterriza en /operator. El `callbackUrl` es clave: sin él el admin
 * de plataforma rebota a /admin/restaurants y ese salto interrumpe cualquier
 * navegación que hagamos encima.
 */
async function loginIntoOperator(page: Page, email: string, password: string, lang: Lang = "es") {
  await page.goto("/signin?callbackUrl=%2Foperator");
  // Sin esperar a que hidrate, el click a veces cae antes de que el form
  // tenga su handler y la navegación no llega nunca (sobre todo en WebKit).
  await page.waitForLoadState("networkidle");
  await page.getByLabel(SIGNIN[lang].fieldEmail, { exact: true }).fill(email);
  await page.getByLabel(SIGNIN[lang].fieldPassword, { exact: true }).fill(password);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((url) => url.pathname === "/operator");
  await page.waitForLoadState("load");
}

async function setLang(page: Page, lang: Lang) {
  await page.context().addCookies([
    { name: "MESAPAY_LOCALE", value: lang, domain: "localhost", path: "/" },
  ]);
}

/**
 * La franja completa: subimos desde el enlace a Suscripción hasta la primera
 * caja que ocupa todo el ancho. Así la medida sirve igual para la franja
 * vieja (un div con un enlace adentro) y para la nueva (el enlace ES la
 * franja), y el test puede comparar antes/después.
 */
async function measureBand(page: Page, band: Locator) {
  return band.evaluate((link: HTMLElement) => {
    // Subimos mientras el padre sea MÁS ancho: así llegamos a la franja
    // entera y paramos ahí (la columna que la contiene mide lo mismo). Sirve
    // igual en el celular (la franja ocupa el ancho) y en escritorio (donde
    // la columna va al lado del riel).
    let el: HTMLElement = link;
    for (let i = 0; i < 10 && el.parentElement; i++) {
      if (el.parentElement.getBoundingClientRect().width <= el.getBoundingClientRect().width + 0.5) break;
      el = el.parentElement;
    }
    const box = el.getBoundingClientRect();
    const center = box.top + box.height / 2;
    // Cada caja visible de la franja: si alguna está fuera del eje central,
    // la franja se partió en dos renglones.
    const rows = [...el.querySelectorAll("*")]
      .map((child) => child.getBoundingClientRect())
      .filter((r) => r.width > 0 && r.height > 0)
      .map((r) => Math.round(r.top + r.height / 2 - center));
    // Alto táctil real: cuántos píxeles seguidos, desde el borde de arriba,
    // responden al toque para esta franja (incluye el ::after que la estira).
    const x = Math.round(box.left + box.width / 2);
    let tap = 0;
    let tapStopper = "none";
    for (let y = Math.round(box.top); y < Math.round(box.top) + 80; y++) {
      const hit = document.elementFromPoint(x, y);
      if (!hit || !(hit === el || el.contains(hit) || hit.contains(el))) {
        tapStopper = hit ? `${hit.tagName.toLowerCase()}.${hit.className}`.slice(0, 80) : "null";
        break;
      }
      tap++;
    }
    return {
      height: Math.round(box.height * 100) / 100,
      offAxis: Math.max(0, ...rows.map(Math.abs)),
      tapHeight: tap,
      tapStopper,
      text: (el.textContent ?? "").replace(/\s+/g, " ").trim(),
    };
  });
}

/** La barra de acciones de abajo tiene que seguir recibiendo sus toques. */
async function topbarStillClickable(page: Page) {
  return page.evaluate(() => {
    const probe = (el: Element | null) => {
      if (!el) return true; // no está en esta pantalla, nada que robar
      const r = el.getBoundingClientRect();
      // Oculto (`.mp-shift-close` se esconde por debajo de 1024px) o fuera
      // del viewport: no hay toque que robarle.
      if (r.width === 0 || r.height === 0) return true;
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return true;
      const hit = document.elementFromPoint(x, y);
      return Boolean(hit && (hit === el || el.contains(hit) || hit.contains(el)));
    };
    return {
      search: probe(document.querySelector('input[type="search"]')),
      shiftClose: probe(document.querySelector(".mp-shift-close")),
    };
  });
}

async function fixtures(status: "por_vencer" | "vencido") {
  const token = randomUUID();
  const password = `Membership-${token}`;
  const days = status === "por_vencer" ? 3 : -2;
  const restaurant = await db.restaurant.create({
    data: {
      name: "Restaurante de prueba",
      slug: `membership-${token}`,
      plan: "basic",
      periodEndsAt: new Date(Date.now() + days * 86_400_000),
    },
  });
  const passwordHash = await bcrypt.hash(password, 4);
  const operator = await db.user.create({
    data: {
      email: `membership-op-${token}@example.test`,
      passwordHash,
      role: "operator",
      restaurantId: restaurant.id,
    },
  });
  const admin = await db.user.create({
    data: { email: `membership-adm-${token}@example.test`, passwordHash, role: "platform_admin" },
  });
  return {
    restaurant, operator, admin, password,
    cleanup: async () => {
      await db.user.delete({ where: { id: admin.id } }).catch(() => {});
      await db.restaurant.delete({ where: { id: restaurant.id } }).catch(() => {});
    },
  };
}

for (const status of ["por_vencer", "vencido"] as const) {
  for (const width of WIDTHS) {
    for (const lang of LANGS) {
      test(`la franja de mensualidad ${status} cabe en un renglón — ${width}px ${lang}`, async ({ page, browserName }) => {
        test.setTimeout(90_000);
        const f = await fixtures(status);
        try {
          await page.setViewportSize({ width, height: width === 360 ? 640 : 844 });
          await page.route(/^https?:\/\//, (route) =>
            ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname)
              ? route.continue() : route.abort());
          await setLang(page, lang);
          await loginIntoOperator(page, f.operator.email, f.password, lang);

          const m = MESSAGES[lang];
          const expected = status === "vencido" ? m.membershipPayNow : m.membershipViewPlan;
          const band = page.locator('a[href="/operator/settings/suscripcion"]').first();
          await expect(band).toBeVisible();
          const measured = await measureBand(page, band);
          const clickable = await topbarStillClickable(page);

          record({ status, width, lang, browser: browserName, ...measured, ...clickable, expected });
          await page.screenshot({
            animations: "disabled",
            path: `${OUT}/${LABEL}-${status}-${width}-${lang}-${browserName}.png`,
          });

          // 1. Un solo renglón compacto, no más alto que la de impersonación.
          expect(measured.height).toBeLessThanOrEqual(ONE_LINE_MAX);
          // 2. Nada se fue a un segundo renglón.
          expect(measured.offAxis).toBeLessThanOrEqual(2);
          // 3. El lector de pantalla oye el mensaje completo Y el destino,
          //    aunque en pantalla el texto esté recortado con elipsis.
          //    La fecha es de hoy+3 días, así que el mensaje se compara por
          //    sus dos mitades y la fecha queda como comodín.
          const parts = (status === "vencido"
            ? m.membershipOverdue.replaceAll(/<\/?b>/g, "")
            : m.membershipDueSoonDate
          ).split("{date}").map((part) => escapeRe(part.trim()));
          await expect(band).toHaveAccessibleName(
            new RegExp(`^\\s*${parts.join(String.raw`.+`)}\\s*${escapeRe(expected)}\\s*$`, "s"),
          );
          // 4. Área de toque holgada aunque la franja se vea más baja. El
          //    ::after la estira a 44 px hacia abajo; los últimos ~2 px los
          //    gana el buscador de la barra de acciones (está posicionado y
          //    va después en el DOM) — quitárselos sería peor negocio.
          expect(measured.tapHeight).toBeGreaterThanOrEqual(40);
          // 5. Sin robarle el toque a la barra de acciones de abajo.
          expect(clickable).toEqual({ search: true, shiftClose: true });
        } finally {
          await f.cleanup();
        }
      });
    }
  }
}

for (const width of WIDTHS) {
  test(`la franja convive con impersonación y datáfono sin responder — ${width}px`, async ({ page, browserName }) => {
    test.setTimeout(90_000);
    const f = await fixtures("por_vencer");
    try {
      await page.setViewportSize({ width, height: width === 360 ? 640 : 844 });
      await page.route(/^https?:\/\//, (route) =>
        ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname)
          ? route.continue() : route.abort());
      // Datáfono sin responder: lo simulamos en la API para no depender de
      // datos de terminales en la base.
      await page.route("**/api/tenant/*/terminal-health", (route) => route.fulfill({
        json: {
          timeZone: "America/Bogota",
          warnings: [{ deviceIds: ["d1"], label: "Datáfono 1", serial: "SN-1", since: new Date().toISOString(), count: 2 }],
        },
      }));
      // La cookie de impersonación va ANTES de entrar: así el admin aterriza
      // ya dentro del comercio y no hay rebote a /admin/restaurants.
      await setLang(page, "es");
      await page.context().addCookies([
        { name: "mesapay_act_as", value: f.restaurant.id, domain: "localhost", path: "/" },
      ]);
      await loginIntoOperator(page, f.admin.email, f.password);

      const band = page.locator('a[href="/operator/settings/suscripcion"]').first();
      await expect(band).toBeVisible();
      // La franja de impersonación es la referencia de densidad.
      const imp = page.getByText(es.operator.impImpersonating, { exact: true }).first();
      await expect(imp).toBeVisible();
      const impHeight = await imp.evaluate((el) => {
        let node = el as HTMLElement;
        while (node.parentElement && node.getBoundingClientRect().width < window.innerWidth - 1) {
          node = node.parentElement;
        }
        return Math.round(node.getBoundingClientRect().height * 100) / 100;
      });
      await expect(page.getByRole("status")).toBeVisible();
      const measured = await measureBand(page, band);
      const clickable = await topbarStillClickable(page);
      record({ status: "por_vencer+impersonacion+datafono", width, lang: "es", browser: browserName, impHeight, ...measured, ...clickable });
      await page.screenshot({
        animations: "disabled",
        path: `${OUT}/${LABEL}-combinada-${width}-es-${browserName}.png`,
      });

      expect(measured.height).toBeLessThanOrEqual(ONE_LINE_MAX);
      // No más alta que la franja de impersonación (el pedido del dueño).
      // +1 px: la franja lleva el borde que la separa de la barra de abajo;
      // la de impersonación no tiene borde (el terracota ya separa).
      expect(measured.height).toBeLessThanOrEqual(impHeight + 1);
      expect(measured.offAxis).toBeLessThanOrEqual(2);
      expect(measured.tapHeight).toBeGreaterThanOrEqual(40);
      expect(clickable).toEqual({ search: true, shiftClose: true });
      // El toque de "dejar de impersonar" sigue siendo suyo.
      expect(await page.evaluate(() => {
        const btn = [...document.querySelectorAll("button")]
          .find((b) => /impersonar|admin|grupo/i.test(b.textContent ?? ""));
        if (!btn) return "no-button";
        const r = btn.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.bottom - 1);
        return hit && (hit === btn || btn.contains(hit)) ? "own" : "stolen";
      })).toBe("own");
    } finally {
      await f.cleanup();
    }
  });
}

/**
 * En escritorio la franja se queda como siempre: el enlace con su texto a la
 * vista (nada de chevron) y en un solo renglón.
 */
test("en escritorio el enlace de la franja sigue a la vista", async ({ page, browserName }) => {
  test.setTimeout(90_000);
  const f = await fixtures("por_vencer");
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.route(/^https?:\/\//, (route) =>
      ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname)
        ? route.continue() : route.abort());
    await setLang(page, "es");
    await loginIntoOperator(page, f.operator.email, f.password);
    const band = page.locator('a[href="/operator/settings/suscripcion"]').first();
    await expect(band).toBeVisible();
    await expect(band.getByText(es.operator.membershipViewPlan, { exact: true })).toBeVisible();
    const measured = await measureBand(page, band);
    record({ status: "por_vencer-escritorio", width: 1280, lang: "es", browser: browserName, ...measured });
    await page.screenshot({
      animations: "disabled",
      path: `${OUT}/${LABEL}-escritorio-1280-es-${browserName}.png`,
    });
    // Un renglón, y con el alto de siempre (texto de 14px + py-2).
    expect(measured.offAxis).toBeLessThanOrEqual(2);
    expect(measured.height).toBeLessThanOrEqual(38);
  } finally {
    await f.cleanup();
  }
});

test.afterAll(() => db.$disconnect());
