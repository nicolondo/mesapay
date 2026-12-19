import { expect, test, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";

const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
const app = new URL(process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3300");
const local = (host: string) => ["localhost", "127.0.0.1"].includes(host);
test.skip(!local(app.hostname) || !local(database.hostname) || !/^\/mesapay_.*validation$/.test(database.pathname),
  "Sólo servidor y base de validación locales");
test.setTimeout(60_000);
const db = new PrismaClient();

async function fixture() {
  const token = randomUUID();
  const password = randomUUID();
  const restaurant = await db.restaurant.create({ data: {
    slug: "sse-" + token, name: "Café Central", adminOnlyCharge: true, enabledModules: [],
    kitchenAutoFire: false, kitchenPrintEnabled: true,
  } });
  const restaurantId = restaurant.id;
  const user = await db.user.create({ data: {
    restaurantId, role: "operator", email: token + "@example.invalid", name: "Andrea",
    passwordHash: await bcrypt.hash(password, 4),
  } });
  const table = await db.table.create({ data: { restaurantId, number: 1, qrToken: token } });
  const now = new Date();
  const order = await db.order.create({ data: {
    restaurantId, tableId: table.id, shortCode: token, status: "ready", placedAt: now,
    subtotalCents: 2400000, totalCents: 2400000,
  } });
  const orderId = order.id;
  const round = await db.round.create({ data: {
    orderId, seq: 1, status: "ready", placedAt: now, readyAt: now, kitchenStartedAt: now,
  } });
  const item = await db.orderItem.create({ data: {
    orderId, roundId: round.id, nameSnapshot: "Caldo de costilla", qty: 1,
    priceCentsSnapshot: 2400000, kitchenStatus: "ready", station: "kitchen",
    preparationStartedAt: now, preparationFirstStartedAt: now,
  } });
  const publish = (payload: Record<string,string>) =>
    db.platformEvent.create({ data: { restaurantId, orderId, payload: { ...payload, orderId } } });
  return { restaurantId, user, password, item, round, publish };
}

async function login(page: Page, f: Awaited<ReturnType<typeof fixture>>, mobile: boolean) {
  await page.context().addCookies([{name:"MESAPAY_LOCALE",value:"es",url:app.href}]);
  await page.context().route("**/*", route => local(new URL(route.request().url()).hostname)
    ? route.continue() : route.abort());
  const hydrated = page.waitForResponse(r => r.url().endsWith("/api/auth/session"));
  await page.goto("/signin");
  await hydrated;
  await page.locator('input[type="email"]').fill(f.user.email);
  await page.locator('input[type="password"]').fill(f.password);
  const submit = page.locator('button[type="submit"]').first();
  if (mobile) await submit.tap(); else await submit.click();
  await page.waitForURL(u => u.pathname.startsWith("/operator"));
}

for (const scenario of ["kitchen", "tables-to-kitchen", "print/kitchen"] as const) {
  test(`502 con control de caja sin Rappi · ${scenario}`, async ({page}, info) => {
    const f = await fixture();
    const mobile = info.project.name === "mobile";
    try {
      await login(page, f, mobile);
      await page.addInitScript(() => {
        const sources: EventSource[] = [];
        window.EventSource = class extends EventSource {
          constructor(url: string | URL, init?: EventSourceInit) {
            super(url,init);
            if (!String(url).endsWith("/events")) return;
            sources.push(this);
            this.addEventListener("error", () => {
              if (this.readyState === EventSource.CLOSED) document.documentElement.dataset.closed = "yes";
            });
          }
        };
        Object.defineProperty(window, "__activeStreams", { get: () => sources.filter(s => s.readyState === 1).length });
        document.addEventListener("visibilitychange", () => {
          if (document.hidden) document.documentElement.dataset.hidden = "yes";
        });
        // Contar la llamada real del listener, sin abrir el diálogo del sistema.
        document.addEventListener("load", e => {
          const frame = e.target;
          if (frame instanceof HTMLIFrameElement && frame.contentWindow) {
            frame.contentWindow.print = () => {
              const data = document.documentElement.dataset;
              data.prints = String(Number(data.prints ?? 0) + 1);
            };
          }
        }, true);
      });
      const printing = scenario === "print/kitchen";
      const navigate = scenario === "tables-to-kitchen";
      const tickets: string[] = [];
      page.on("request", r => {
        const url = new URL(r.url());
        if (url.pathname === "/api/operator/print/ticket") tickets.push(url.searchParams.get("roundId")!);
      });
      let down = true;
      let failures = 0;
      let rotate = printing;
      await page.route("**/events", route => {
        // En impresión, llegar al 502 al renovar una conexión 200 ya abierta.
        if (rotate) {
          rotate = false;
          return route.fulfill({status:200,contentType:"text/event-stream",body:'data: {"type":"hello"}\n\n'});
        }
        if (!down) return route.continue();
        failures++;
        return route.fulfill({status:502,contentType:"text/plain",body:"Bad Gateway"});
      });
      await page.goto("/operator/" + (navigate ? "tables" : scenario));
      await expect.poll(() => failures, {timeout:12000}).toBeGreaterThan(0);
      const root = page.locator("html");
      await expect(root).toHaveAttribute("data-closed","yes",{timeout:12000});
      await root.evaluate(el => { el.dataset.originalDocument = "yes"; });
      const streams = () => page.evaluate(() => Reflect.get(window,"__activeStreams"));
      expect(await streams()).toBe(0);
      const ticket = {type:"ticket.printable", station:"kitchen", roundId:f.round.id};
      if (printing) {
        await f.publish({...ticket,roundId:randomUUID()});
      } else if (!navigate) {
        await expect(page.getByText(f.item.nameSnapshot).first()).toBeVisible();
        await db.orderItem.update({where:{id:f.item.id},data:{nameSnapshot:"Ajiaco al reconectar"}});
      }

      down = false;
      if (navigate) {
        if (mobile) await page.getByRole("button",{name:"Abrir menú",exact:true}).tap();
        const link = page.locator('a[href="/operator/kitchen"]:visible').first();
        if (mobile) await link.tap(); else await link.click();
        await expect(page).toHaveURL(/\/operator\/kitchen$/);
      }
      await expect.poll(streams,{timeout:15000}).toBe(1);
      if (printing) {
        await f.publish(ticket);
        await f.publish(ticket);
        await expect(root).toHaveAttribute("data-prints","1",{timeout:10000});
        await expect(page.locator("iframe[srcdoc]")).toHaveAttribute("srcdoc",/Caldo de costilla/);
      } else {
        if (!navigate) await expect(page.getByText("Ajiaco al reconectar").first()).toBeVisible();
        await db.orderItem.update({where:{id:f.item.id},data:{nameSnapshot:"Sopa de plátano"}});
        await f.publish({type:"order.updated"});
        await expect(page.getByText("Sopa de plátano").first()).toBeVisible({timeout:10000});
      }
      // El suscriptor del layout anterior al 502 tiene que seguir vivo.
      await f.publish({type:"order.bill_requested",tableLabel:"Terraza 4",source:"staff"});
      await expect(page.getByRole("alertdialog")).toContainText("Terraza 4",{timeout:10000});
      await expect(root).toHaveAttribute("data-original-document","yes");
      await expect(root).not.toHaveAttribute("data-hidden","yes");
      expect(await streams()).toBe(1);
      if (printing) {
        expect(tickets).toEqual([f.round.id]);
        await expect(root).toHaveAttribute("data-prints","1");
      }
    } finally {
      if (!page.isClosed()) await page.goto("about:blank");
      await db.restaurant.delete({where:{id:f.restaurantId}});
      await db.platformEvent.deleteMany({where:{restaurantId:f.restaurantId}});
    }
  });
}
test.afterAll(async () => { await db.$disconnect(); });
