import { test, expect, type Browser, type BrowserContext, type Page, type Locator } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import bcrypt from "bcryptjs";
import es from "../messages/es.json";
import en from "../messages/en.json";
import pt from "../messages/pt.json";

/**
 * La franja de la mensualidad en el panel del operador tiene que caber en UN
 * renglón en el celular (390 px del iPhone y 360 px del datáfono Sunmi), en
 * los tres idiomas y conviviendo con las otras franjas. Antes el `flex-wrap`
 * mandaba el enlace a un segundo renglón y la franja se comía ~69 px de alto
 * (89 la de vencida).
 *
 * Y tiene que caber SIN invadir a nadie: una versión anterior estiraba el
 * área táctil con un ::after y se quedaba con las primeras filas de píxeles
 * de «Nueva orden» y «Ir a una sección» — un toque en el borde de arriba
 * del «+» abría Suscripción. Por eso acá no sólo medimos la franja:
 * barremos la fila superior de los controles de abajo comprobando que
 * ningún punto le pertenece, y damos un toque real en el borde del «+».
 *
 * Entramos UNA sola vez por usuario y reusamos la sesión: `src/auth.ts`
 * limita a 60 accesos por IP cada 5 minutos y una suite que entra en cada
 * caso se autobloquea a mitad de camino.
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
type Lang = keyof typeof MESSAGES;
const LANGS: Lang[] = ["es", "en", "pt"];
const WIDTHS = [390, 360] as const;
const HEIGHT_FOR = (width: number) => (width === 360 ? 640 : 844);
/** Alto de la franja de impersonación (29,75) más su borde: el techo. */
const ONE_LINE_MAX = 34;
/** WCAG 2.2 AA para texto normal. */
const MIN_CONTRAST = 4.5;

/** Dónde dejamos las capturas y las medidas de esta corrida. */
const OUT = process.env.BANNER_OUT_DIR ?? "/tmp/mensualidad";
const LABEL = process.env.BANNER_LABEL ?? "run";
const MEASUREMENTS = `${OUT}/measurements-${LABEL}.jsonl`;
const escapeRe = (v: string) => v.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

function record(row: Record<string, unknown>) {
  mkdirSync(dirname(MEASUREMENTS), { recursive: true });
  appendFileSync(MEASUREMENTS, `${JSON.stringify({ label: LABEL, ...row })}\n`);
}

// ── Fixtures compartidos ────────────────────────────────────────────────
type Tenant = { restaurantId: string; storage: string };
const sessions: { porVencer?: Tenant; vencido?: Tenant; admin?: string } = {};
const created: string[] = [];
const authDir = join(tmpdir(), `mesapay-membership-${randomUUID()}`);

/** Deja pasar sólo tráfico local: ningún test toca la red de verdad. */
const localOnly = (page: Page) =>
  page.route(/^https?:\/\//, (route) =>
    ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname)
      ? route.continue() : route.abort());

/** Entra una vez y guarda la sesión en disco para reusarla. */
async function signInOnce(browser: Browser, email: string, password: string, file: string) {
  const context = await browser.newContext({ baseURL: process.env.PLAYWRIGHT_BASE_URL });
  const page = await context.newPage();
  await localOnly(page);
  await page.goto("/signin?callbackUrl=%2Foperator");
  // Sin esperar a que hidrate, el click a veces cae antes de que el form
  // tenga su handler y la navegación no llega nunca (sobre todo en WebKit).
  await page.waitForLoadState("networkidle");
  await page.getByLabel(es.signin.fieldEmail, { exact: true }).fill(email);
  await page.getByLabel(es.signin.fieldPassword, { exact: true }).fill(password);
  await Promise.all([
    page.waitForResponse((r) => /\/api\/auth\//.test(r.url()) && r.request().method() === "POST", { timeout: 30_000 }),
    page.locator('button[type="submit"]').click(),
  ]);
  await page.waitForURL((url) => !url.pathname.startsWith("/signin"), { timeout: 30_000 });
  const path = join(authDir, file);
  await context.storageState({ path });
  await context.close();
  return path;
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(180_000);
  mkdirSync(authDir, { recursive: true });
  const password = `Membership-${randomUUID()}`;
  const passwordHash = await bcrypt.hash(password, 4);
  for (const [key, days] of [["porVencer", 3], ["vencido", -2]] as const) {
    const token = randomUUID();
    const restaurant = await db.restaurant.create({
      data: {
        name: "Restaurante de prueba",
        slug: `membership-${token}`,
        plan: "basic",
        periodEndsAt: new Date(Date.now() + days * 86_400_000),
      },
    });
    created.push(restaurant.id);
    const user = await db.user.create({
      data: {
        email: `membership-${key.toLowerCase()}-${token}@example.test`,
        passwordHash, role: "operator", restaurantId: restaurant.id,
      },
    });
    sessions[key] = {
      restaurantId: restaurant.id,
      storage: await signInOnce(browser, user.email, password, `${key}.json`),
    };
  }
  const admin = await db.user.create({
    data: { email: `membership-admin-${randomUUID()}@example.test`, passwordHash, role: "platform_admin" },
  });
  sessions.admin = await signInOnce(browser, admin.email, password, "admin.json");
  await db.user.update({ where: { id: admin.id }, data: { email: admin.email } });
  created.push(`user:${admin.id}`);
});

test.afterAll(async () => {
  for (const id of created) {
    if (id.startsWith("user:")) await db.user.delete({ where: { id: id.slice(5) } }).catch(() => {});
    else await db.restaurant.delete({ where: { id } }).catch(() => {});
  }
  await db.$disconnect();
});

/** Abre /operator con una sesión ya hecha, en el ancho y el idioma pedidos. */
async function openOperator(browser: Browser, options: {
  storage: string; width: number; lang: Lang;
  cookies?: { name: string; value: string }[];
  beforeLoad?: (page: Page) => Promise<void>;
}): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    storageState: options.storage,
    viewport: { width: options.width, height: HEIGHT_FOR(options.width) },
    hasTouch: true,
    locale: "es-CO",
    baseURL: process.env.PLAYWRIGHT_BASE_URL,
  });
  await context.addCookies([
    { name: "MESAPAY_LOCALE", value: options.lang, domain: "localhost", path: "/" },
    ...(options.cookies ?? []).map((c) => ({ ...c, domain: "localhost", path: "/" })),
  ]);
  const page = await context.newPage();
  await localOnly(page);
  await options.beforeLoad?.(page);
  await page.goto("/operator");
  await page.waitForLoadState("load");
  return { context, page };
}

// ── Medidas ─────────────────────────────────────────────────────────────

/**
 * Marca la franja entera con `data-band` para que las comprobaciones de
 * abajo la encuentren sin repetir la búsqueda. Subimos desde el enlace a
 * Suscripción mientras el padre sea MÁS ancho: así llegamos a la franja
 * completa y paramos ahí (la columna que la contiene mide lo mismo). Sirve
 * igual para la franja vieja (un div con un enlace adentro) y para la nueva
 * (el enlace ES la franja), así que el test puede comparar antes/después.
 */
async function markBand(link: Locator) {
  await link.evaluate((el: HTMLElement) => {
    let node: HTMLElement = el;
    for (let i = 0; i < 10 && node.parentElement; i++) {
      if (node.parentElement.getBoundingClientRect().width <= node.getBoundingClientRect().width + 0.5) break;
      node = node.parentElement;
    }
    document.querySelectorAll("[data-band]").forEach((old) => old.removeAttribute("data-band"));
    node.setAttribute("data-band", "");
  });
}

async function measureBand(page: Page) {
  return page.evaluate(() => {
    const el = document.querySelector("[data-band]") as HTMLElement;
    const box = el.getBoundingClientRect();
    const center = box.top + box.height / 2;
    // Cada caja visible de la franja: si alguna está fuera del eje central,
    // la franja se partió en dos renglones.
    const rows = [...el.querySelectorAll("*")]
      .map((child) => child.getBoundingClientRect())
      .filter((r) => r.width > 0 && r.height > 0)
      .map((r) => Math.round(r.top + r.height / 2 - center));
    // Dónde responde al toque. Tiene que ser su propia caja: ni menos (sería
    // un aviso que no se puede tocar) ni más (le estaría quitando el toque a
    // los controles de abajo).
    const x = Math.round(box.left + box.width / 2);
    let first: number | null = null;
    let last: number | null = null;
    for (let y = Math.round(box.top) - 5; y < Math.round(box.bottom) + 10; y++) {
      const hit = document.elementFromPoint(x, y);
      if (!hit || !(hit === el || el.contains(hit))) continue;
      if (first === null) first = y;
      last = y;
    }
    return {
      height: Math.round(box.height * 100) / 100,
      offAxis: Math.max(0, ...rows.map(Math.abs)),
      // Cuánto se SALE de la caja la zona que responde al toque, por arriba
      // y por abajo. Positivo = se pasa de su caja. Toleramos 1 px: cuando
      // la franja arranca en una coordenada fraccionaria (apilada bajo las
      // otras franjas) el navegador redondea la caja pintada y el hit-test
      // cae un píxel antes o después que `getBoundingClientRect`. El robo
      // de verdad lo cazan `invaded` y `perControl`, que van por control.
      overflowTop: first === null ? null : Math.round(box.top) - first,
      overflowBottom: last === null ? null : last - (Math.round(box.bottom) - 1),
      // Y cuánto responde en total, para que tampoco se quede corta.
      hitHeight: first === null || last === null ? 0 : last - first + 1,
      text: (el.textContent ?? "").replace(/\s+/g, " ").trim(),
    };
  });
}

/**
 * Barre la fila superior de píxeles (y las tres primeras) de cada control
 * que esté justo debajo de la franja: ni un solo punto puede pertenecerle.
 */
async function sweepNeighbours(page: Page) {
  return page.evaluate(() => {
    const band = document.querySelector("[data-band]") as HTMLElement;
    const bandBox = band.getBoundingClientRect();
    const invaded: { label: string; rows: number[]; top: number }[] = [];
    const controls = [...document.querySelectorAll<HTMLElement>(
      'button, a[href], input, select, textarea, [role="button"]',
    )].filter((el) => !band.contains(el) && !el.contains(band));
    for (const el of controls) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      // Sólo lo que vive debajo de la franja y cerca de ella.
      if (r.top < bandBox.bottom - 1 || r.top > bandBox.bottom + 60) continue;
      if (r.bottom > window.innerHeight) continue;
      const rows: number[] = [];
      for (let dy = 0; dy < 3; dy++) {
        const y = r.top + dy + 0.5;
        if (y > window.innerHeight) break;
        let hits = 0;
        for (let x = Math.ceil(r.left); x < Math.min(r.right, window.innerWidth); x++) {
          const hit = document.elementFromPoint(x, y);
          if (hit && (hit === band || band.contains(hit))) hits++;
        }
        rows.push(hits);
      }
      if (rows.some((n) => n > 0)) {
        invaded.push({
          label: (el.getAttribute("aria-label") || el.textContent || el.tagName).replace(/\s+/g, " ").trim().slice(0, 40),
          rows,
          top: Math.round(r.top),
        });
      }
    }
    return invaded;
  });
}

/**
 * Contraste real del texto de la franja contra su fondo. Componemos los
 * fondos con un canvas: así da igual que el navegador devuelva `rgb()`,
 * `oklab()` o `color(srgb …)` — todos acaban en bytes sRGB.
 */
async function measureContrast(page: Page) {
  return page.evaluate(() => {
    const band = document.querySelector("[data-band]") as HTMLElement;
    const text = (band.querySelector("span") ?? band) as HTMLElement;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d")!;
    const paint = (layers: string[]) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, 1, 1);
      for (const layer of layers) {
        ctx.fillStyle = layer;
        ctx.fillRect(0, 0, 1, 1);
      }
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      return [r, g, b] as [number, number, number];
    };
    // Fondos de fuera hacia adentro, para pintarlos en ese orden.
    const backgrounds: string[] = [];
    for (let node: HTMLElement | null = text; node; node = node.parentElement) {
      const color = getComputedStyle(node).backgroundColor;
      if (color && color !== "transparent" && !color.includes(", 0)") && !color.endsWith(" 0)")) {
        backgrounds.unshift(color);
      }
    }
    const toHex = ([r, g, b]: [number, number, number]) =>
      `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
    const bg = paint(backgrounds);
    const fg = paint([...backgrounds, getComputedStyle(text).color]);
    const lum = ([r, g, b]: [number, number, number]) => {
      const ch = [r, g, b].map((v) => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
    };
    const [a, z] = [lum(fg), lum(bg)].sort((p, q) => q - p);
    return {
      foreground: toHex(fg),
      background: toHex(bg),
      contrast: Math.round(((a + 0.05) / (z + 0.05)) * 100) / 100,
    };
  });
}

const bandOf = (page: Page) => page.locator('a[href="/operator/settings/suscripcion"]').first();

test("débito activo sin tarjeta guardada en las dos pantallas", async ({ browser, browserName }) => {
  const restaurantId = sessions.porVencer!.restaurantId;
  const { periodEndsAt } = await db.restaurant.findUniqueOrThrow({ where: { id: restaurantId } });
  const chargeAt = new Date(Date.now() - 2 * 3600000);
  await db.restaurant.update({ where: { id: restaurantId }, data: {
    periodEndsAt: chargeAt,
    billingSubscription: { create: {
      plan: "basic", amountCents: 10000, currency: "COP", status: "active",
      kushkiSubscriptionId: "mock-subscription", nextChargeAt: chargeAt,
    } },
  } });
  try {
    const { context, page } = await openOperator(browser, {
      storage: sessions.admin!, width: 390, lang: "es",
      cookies: [{ name: "mesapay_act_as", value: restaurantId }],
    });
    try {
      await expect(page.getByText(es.operator.impImpersonating, { exact: true }).first()).toBeVisible();
      await expect(page.getByRole("link", { name: new RegExp(es.operator.membershipViewPlan) })).toHaveCount(0);
      await expect(page.getByRole("link", { name: new RegExp(es.operator.membershipPayNow) })).toHaveCount(0);
      await page.screenshot({ path: join(OUT, `operador-390-${browserName}.png`) });
      await page.goto("/operator/settings/suscripcion");
      await expect(page.getByText(es.opSubscription.autoDebitActive, { exact: true })).toBeVisible();
      await expect(page.getByText(es.opSubscription.noAutoDebit)).toHaveCount(0);
      await page.screenshot({ path: join(OUT, `suscripcion-390-${browserName}.png`) });

      const pendingLabel = es.opAdmin.unconfirmedDebit.split("{date}")[0];
      await expect(page.getByText(pendingLabel)).toHaveCount(0);
      for (const route of ["/admin/resumen", "/admin/restaurants"]) {
        await page.goto(route);
        await expect(page.getByText(pendingLabel).filter({ visible: true }).first()).toBeVisible();
      }

      const staleCharge = new Date(Date.now() - 49 * 3600000);
      await db.restaurant.update({ where: { id: restaurantId }, data: {
        periodEndsAt: staleCharge, billingSubscription: { update: { nextChargeAt: staleCharge } },
      } });
      await page.goto("/operator");
      await expect(page.getByRole("link", { name: new RegExp(es.operator.membershipPayNow) })).toBeVisible();

    } finally {
      await context.close();
    }
  } finally {
    await db.restaurant.update({ where: { id: restaurantId }, data: { periodEndsAt, billingSubscription: { delete: true } } });
  }
});

// ── Casos ───────────────────────────────────────────────────────────────

for (const status of ["por_vencer", "vencido"] as const) {
  for (const width of WIDTHS) {
    for (const lang of LANGS) {
      test(`la franja de mensualidad ${status} cabe en un renglón — ${width}px ${lang}`, async ({ browser, browserName }) => {
        test.setTimeout(90_000);
        const tenant = status === "vencido" ? sessions.vencido! : sessions.porVencer!;
        const { context, page } = await openOperator(browser, { storage: tenant.storage, width, lang });
        try {
          const m = MESSAGES[lang];
          const expected = status === "vencido" ? m.membershipPayNow : m.membershipViewPlan;
          const band = bandOf(page);
          await expect(band).toBeVisible();
          await markBand(band);
          const measured = await measureBand(page);
          const contrast = await measureContrast(page);
          const invaded = await sweepNeighbours(page);

          record({ status, width, lang, browser: browserName, ...measured, ...contrast, invaded, expected });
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
          // 4. La franja responde en su propia caja y en ninguna otra parte:
          //    nada por fuera (robaría toques) y casi todo por dentro.
          expect(measured.overflowTop).toBeLessThanOrEqual(1);
          expect(measured.overflowBottom).toBeLessThanOrEqual(1);
          expect(measured.hitHeight).toBeGreaterThanOrEqual(measured.height - 2);
          // 5. Y no le quita ni un píxel a los controles de abajo.
          expect(invaded).toEqual([]);
          // 6. Contraste del texto sobre el fondo de la propia franja.
          expect(contrast.contrast).toBeGreaterThanOrEqual(MIN_CONTRAST);
        } finally {
          await context.close();
        }
      });
    }
  }
}

for (const width of WIDTHS) {
  test(`la franja convive con impersonación y datáfono sin responder — ${width}px`, async ({ browser, browserName }) => {
    test.setTimeout(90_000);
    const { context, page } = await openOperator(browser, {
      storage: sessions.admin!,
      width,
      lang: "es",
      // La cookie de impersonación va puesta de entrada: así el admin
      // aterriza ya dentro del comercio y no hay rebote a /admin/restaurants.
      cookies: [{ name: "mesapay_act_as", value: sessions.porVencer!.restaurantId }],
      // Datáfono sin responder: lo simulamos en la API para no depender de
      // datos de terminales en la base.
      beforeLoad: async (p) => { await p.route("**/api/tenant/*/terminal-health", (route) => route.fulfill({
        json: {
          timeZone: "America/Bogota",
          warnings: [{ deviceIds: ["d1"], label: "Datáfono 1", serial: "SN-1", since: new Date().toISOString(), count: 2 }],
        },
      })); },
    });
    try {
      const band = bandOf(page);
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
      await markBand(band);
      const measured = await measureBand(page);
      const invaded = await sweepNeighbours(page);
      record({ status: "por_vencer+impersonacion+datafono", width, lang: "es", browser: browserName, impHeight, ...measured, invaded });
      await page.screenshot({
        animations: "disabled",
        path: `${OUT}/${LABEL}-combinada-${width}-es-${browserName}.png`,
      });

      expect(measured.height).toBeLessThanOrEqual(ONE_LINE_MAX);
      // +1 px: la franja lleva el borde que la separa de la barra de abajo;
      // la de impersonación no tiene borde (el terracota ya separa).
      expect(measured.height).toBeLessThanOrEqual(impHeight + 1);
      expect(measured.offAxis).toBeLessThanOrEqual(2);
      expect(measured.overflowTop).toBeLessThanOrEqual(1);
      expect(measured.overflowBottom).toBeLessThanOrEqual(1);
      expect(invaded).toEqual([]);
      // El toque de "dejar de impersonar" sigue siendo suyo, hasta el borde.
      expect(await page.evaluate(() => {
        const btn = [...document.querySelectorAll("button")]
          .find((b) => /impersonar|admin|grupo/i.test(b.textContent ?? ""));
        if (!btn) return "no-button";
        const r = btn.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.bottom - 1);
        return hit && (hit === btn || btn.contains(hit)) ? "own" : "stolen";
      })).toBe("own");
    } finally {
      await context.close();
    }
  });
}

/**
 * El barrido fino que destapó el problema del ::after: fila superior
 * completa de los controles de la barra de abajo, en los dos shells, más un
 * toque REAL con el dedo en el borde de arriba del «+».
 */
for (const shell of ["cockpit", "classic"] as const) {
  for (const width of WIDTHS) {
    test(`la franja no invade los controles de abajo — ${shell} ${width}px`, async ({ browser, browserName }) => {
      test.setTimeout(120_000);
      const { context, page } = await openOperator(browser, {
        storage: sessions.porVencer!.storage,
        width,
        lang: "es",
        cookies: shell === "classic" ? [{ name: "mp_shell", value: "classic" }] : [],
      });
      try {
        const band = bandOf(page);
        await expect(band).toBeVisible();
        await markBand(band);
        const invaded = await sweepNeighbours(page);
        const measured = await measureBand(page);

        // Los controles que el revisor vio invadidos, uno por uno y por su
        // nombre, además del barrido genérico de arriba.
        const named = [
          page.getByRole("button", { name: es.operator.newOrder }).first(),
          page.getByRole("button", { name: es.workspaceUi.findSection }).first(),
          page.locator('input[type="search"]').first(),
          page.getByRole("button", { name: es.operator.openMenu }).first(),
        ];
        const perControl: { label: string; rows: number[] }[] = [];
        for (const control of named) {
          if (await control.count() === 0 || !(await control.isVisible())) continue;
          perControl.push(await control.evaluate((el: HTMLElement) => {
            const bandEl = document.querySelector("[data-band]") as HTMLElement;
            const r = el.getBoundingClientRect();
            const rows: number[] = [];
            for (let dy = 0; dy < 3; dy++) {
              let hits = 0;
              for (let x = Math.ceil(r.left); x < Math.min(r.right, window.innerWidth); x++) {
                const hit = document.elementFromPoint(x, r.top + dy + 0.5);
                if (hit && (hit === bandEl || bandEl.contains(hit))) hits++;
              }
              rows.push(hits);
            }
            return { label: (el.getAttribute("aria-label") || el.tagName).trim(), rows };
          }));
        }

        // Y un toque de verdad en el borde superior del «+»: tiene que
        // quedarse en /operator, no irse a Suscripción.
        const plus = page.getByRole("button", { name: es.operator.newOrder }).first();
        let tappedUrl = page.url();
        if (await plus.count() > 0 && await plus.isVisible()) {
          const box = (await plus.boundingBox())!;
          await page.touchscreen.tap(box.x + box.width / 2, box.y + 1);
          await page.waitForTimeout(700);
          tappedUrl = page.url();
        }

        record({ status: `no-invade-${shell}`, width, lang: "es", browser: browserName, ...measured, invaded, perControl, tappedUrl });
        await page.screenshot({
          animations: "disabled",
          path: `${OUT}/${LABEL}-no-invade-${shell}-${width}-es-${browserName}.png`,
        });

        expect(invaded).toEqual([]);
        for (const control of perControl) expect({ [control.label]: control.rows }).toEqual({ [control.label]: [0, 0, 0] });
        expect(tappedUrl).not.toContain("/operator/settings/suscripcion");
        expect(measured.overflowTop).toBeLessThanOrEqual(1);
        expect(measured.overflowBottom).toBeLessThanOrEqual(1);
        expect(measured.hitHeight).toBeGreaterThanOrEqual(measured.height - 2);
      } finally {
        await context.close();
      }
    });
  }
}

/**
 * En escritorio la franja se queda como siempre: el enlace con su texto a la
 * vista (nada de chevron) y en un solo renglón.
 */
test("en escritorio el enlace de la franja sigue a la vista", async ({ browser, browserName }) => {
  test.setTimeout(90_000);
  const { context, page } = await openOperator(browser, { storage: sessions.porVencer!.storage, width: 1280, lang: "es" });
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    const band = bandOf(page);
    await expect(band).toBeVisible();
    await expect(band.getByText(es.operator.membershipViewPlan, { exact: true })).toBeVisible();
    await markBand(band);
    const measured = await measureBand(page);
    const invaded = await sweepNeighbours(page);
    record({ status: "por_vencer-escritorio", width: 1280, lang: "es", browser: browserName, ...measured, invaded });
    await page.screenshot({
      animations: "disabled",
      path: `${OUT}/${LABEL}-escritorio-1280-es-${browserName}.png`,
    });
    // Un renglón, y con el alto de siempre (texto de 14px + py-2).
    expect(measured.offAxis).toBeLessThanOrEqual(2);
    expect(measured.height).toBeLessThanOrEqual(38);
    expect(invaded).toEqual([]);
  } finally {
    await context.close();
  }
});

/** El rojo de la franja vencida es el que menos margen tiene; el ámbar va
 *  más holgado. Los dos se miden sobre el fondo real que pinta el navegador,
 *  no sobre el valor del token. */
for (const [status, minimum] of [["vencido", 5], ["por_vencer", MIN_CONTRAST]] as const) {
  test(`el texto de la franja ${status} cumple el contraste AA`, async ({ browser, browserName }) => {
    test.setTimeout(90_000);
    const tenant = status === "vencido" ? sessions.vencido! : sessions.porVencer!;
    const { context, page } = await openOperator(browser, { storage: tenant.storage, width: 360, lang: "es" });
    try {
      const band = bandOf(page);
      await expect(band).toBeVisible();
      await markBand(band);
      const contrast = await measureContrast(page);
      record({ status: `contraste-${status}`, width: 360, lang: "es", browser: browserName, ...contrast, minimum });
      expect(contrast.contrast).toBeGreaterThanOrEqual(minimum);
    } finally {
      await context.close();
    }
  });
}
