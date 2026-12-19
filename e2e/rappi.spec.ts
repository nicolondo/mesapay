import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { randomInt, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import bcrypt from "bcryptjs";
import { encrypt } from "../src/lib/crypto";
import es from "../messages/es.json";
import en from "../messages/en.json";
import pt from "../messages/pt.json";

const t = es.rappi;
const base = new URL(process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3300");
const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
const local = ["127.0.0.1","localhost"].includes(base.hostname) && database.host==="127.0.0.1:5545" &&
  database.pathname==="/mesapay_rappi_validation" && process.env.RAPPI_MODE==="mock";
test.skip(!local,"Sólo simulador y PostgreSQL local aislado");
test.setTimeout(240000);
test.use({locale:process.env.RAPPI_BROWSER_LOCALE ?? "es-CO",actionTimeout:15000,navigationTimeout:30000});
const db = new PrismaClient();
const storeId = String(randomInt(1000000,10000000));
const secret = randomUUID();
const password = "Fixture-"+randomUUID();
const email = (role:string)=>role+storeId+"@example.invalid";
let restaurantId: string, storeKey: string, menuId: string;

test.beforeAll(async()=>{
  if (!local) return;
  const tenant = await db.restaurant.create({ data:{
    name:"La Huerta del Parque",country:"CO",slug:"huerta-"+storeId,enabledModules:["rappi"],
    kitchenAutoFire:true,hasBar:true,barAutoFire:true,enabledPaymentMethods:["cash"],
  } });
  restaurantId = tenant.id;
  storeKey = (await db.rappiStore.create({data:{restaurantId,storeId,webhookSecretEnc:encrypt(secret)}})).id;
  const passwordHash = await bcrypt.hash(password,10);
  await db.user.createMany({data:[
    {role:"operator",restaurantId,email:email("operator"),name:"Andrea",passwordHash},
    {role:"platform_admin",email:email("admin"),name:"Simón",passwordHash},
  ]});
  await db.table.createMany({data:[1,2,3,4].map(number=>({restaurantId,number,qrToken:randomUUID()}))});
  const drinks = await db.category.create({data:{restaurantId,label:"Bebidas",slug:"bebidas",prepStation:"bar"}});
  await db.menuItem.create({data:{restaurantId,categoryId:drinks.id,name:"Limonada de coco",priceCents:900000}});
  const category = await db.category.create({data:{restaurantId,label:"Hamburguesas",slug:"hamburguesas"}});
  menuId = (await db.menuItem.create({data:{restaurantId,categoryId:category.id,name:"Hamburguesa artesanal",priceCents:2800000,
    modifiers:[{id:"queso",type:"checkbox",label:"Adicionales",opts:["Queso costeño"]}],
  }})).id;
});
// Cada caso comparte el comercio, pero no los avisos de casos anteriores.
test.beforeEach(async()=>{
  if(!local) return;
  for(const state of ["cancelled","rejected","ready","accepted"] as const)
    await db.rappiOrder.updateMany({where:{storeKey,state},data:{noticeAck:state==="ready"?"accepted":state}});
});
test.afterAll(async()=>{
  if (restaurantId) {
    await db.user.deleteMany({where:{email:{in:[email("operator"),email("admin")]}}});
    await db.rappiOrder.deleteMany({where:{storeKey}});
    await db.order.deleteMany({where:{restaurantId}});
    await db.restaurant.delete({where:{id:restaurantId}});
  }
  await db.$disconnect();
});
async function simulate(variant:string,id:string) {
  await promisify(execFile)(process.execPath,["scripts/rappi-simulate.mjs",variant,storeId,id],{
    env:{...process.env,RAPPI_SIM_PORT:base.port,RAPPI_SIM_SECRET:secret},
  });
}
const card = (page:Page,id:string)=>page.getByTestId("rappi-order").filter({hasText:"#"+id});
const press = (l:Locator)=>test.info().project.name==="mobile" ? l.tap() : l.click();
const dialog = (p:Page)=>p.locator("dialog[open].rp-modal");
async function dish(page:Page,name:string) {
  const change=dialog(page).getByRole("button",{name:t.differentDish});
  if(await change.isVisible()) await press(change);
  await dialog(page).getByRole("searchbox").fill(name);
  await press(dialog(page).getByRole("button",{name,exact:true}));
}
const submit = (p:Page)=>press(dialog(p).locator('button[type=submit]'));
const action = (page:Page,id:string,name:string)=>press(card(page,id).getByRole("button",{name,exact:true}));
const inbox = "/operator/rappi";
const state = (page:Page,id:string,value:string)=>expect(card(page,id)).toHaveAttribute("data-state",value,{timeout:18000});

// Un inicio real por rol y worker. Reutilizar sólo la cookie efímera de
// sesión en memoria, sin agotar el cupo de autenticaciones de la aplicación.
const sessions=new Map<string,Awaited<ReturnType<BrowserContext["cookies"]>>>();
async function login(target:Page,role:string) {
  await target.context().addCookies([{name:"MESAPAY_LOCALE",value:"es",url:base.href}]);
  await target.context().route("**/*",route=>{
    const url = new URL(route.request().url());
    return ["localhost","127.0.0.1"].includes(url.hostname) ? route.continue() : route.abort();
  });
  const saved=sessions.get(role);
  if(saved) {
    await target.context().addCookies(saved);
    return;
  }
  // Aislar las dos redirecciones de WebKit del recorrido bajo prueba.
  const page=await target.context().newPage();
  const hydrated = page.waitForResponse(r=>r.url().endsWith("/api/auth/session"));
  await page.goto("/signin");
  await hydrated;
  await page.locator('input[type="email"]').fill(email(role));
  await page.locator('input[type="password"]').fill(password);
  await press(page.locator('button[type="submit"]').first());
  await page.waitForURL(u=>role==="admin"?u.pathname==="/admin/restaurants":u.pathname.startsWith("/operator"),{timeout:15000});
  const cookies=(await page.context().cookies()).filter(c=>c.name.includes("authjs.session-token"));
  expect(cookies.length).toBeGreaterThan(0);
  sessions.set(role,cookies);
  await page.close();
  await target.bringToFront();
}

async function inspect(page:Page,name:string,target?:Locator) {
  const mobile = test.info().project.name==="mobile";
  if (name==="aviso") await expect(page.locator(".rp-banner")).toHaveCSS("display","flex");
  const widths = mobile ? [390] : [1024,600,820,1280];
  for (const width of widths) {
    if (!mobile) await page.setViewportSize({width,height:width===1280?900:1024});
    if (target) await target.evaluate(e=>e.scrollIntoView({block:e.id==="rappi"?"start":"center",behavior:"instant"}));
    await page.evaluate(()=>document.fonts.ready);
    await page.waitForTimeout(180);
    const overflow = await page.evaluate(()=>({
      page:Math.max(0,document.documentElement.scrollWidth-window.innerWidth),
      controls:[...document.querySelectorAll(".rp-money,.rp-btn,.rp-time,.rp-sound,[data-rappi-code]")].filter(e=>
        e.clientWidth && (e.scrollWidth>e.clientWidth+2 || (e.closest('dialog[open]') && e.getBoundingClientRect().right>e.closest('dialog')!.getBoundingClientRect().right))).map(e=>e.className),
    }));
    expect.soft(overflow,name+" "+width).toEqual({page:0,controls:[]});
    if (process.env.RAPPI_SHOTS && [1280,820,390].includes(width))
      await page.screenshot({path:process.env.RAPPI_SHOTS+"/"+name+"-"+width+".png",scale:"css",animations:"disabled",style:"nextjs-portal{display:none!important}"});
  }
}
test("Bandeja, sonido, equivalencias, decisiones y cancelación por SSE",async({page,context})=>{
  await page.addInitScript(()=>{
    const ctx = window.AudioContext;
    if (!ctx) return;
    const create = ctx.prototype.createOscillator;
    ctx.prototype.createOscillator=function(){
      document.documentElement.dataset.chimes=String(Number(document.documentElement.dataset.chimes||0)+1);
      return create.call(this);
    };
  });
  await login(page,"operator");
  await page.goto("/operator/tables");
  await expect(page.locator('a[href="/operator/rappi"]').first()).toBeAttached({timeout:15000});
  await page.keyboard.press("Tab");
  await expect(page.locator(":focus")).toHaveCount(1);
  await press(page.locator("h1").first());
  await simulate("bistro","825731");
  const banner = page.getByTestId("rappi-alert").filter({hasText:"Rappi"});
  await expect(banner).toBeVisible({timeout:18000});
  await expect.poll(()=>page.evaluate(()=>Number(document.documentElement.dataset.chimes||0)),{timeout:18000}).toBeGreaterThan(0);
  await inspect(page,"aviso");
  const sound = banner.locator(".rp-sound");
  await press(sound);
  await expect(sound).toHaveAttribute("aria-pressed","false");
  await press(sound);
  await expect(sound).toHaveAttribute("aria-pressed","true");
  await press(banner.locator("a"));
  await state(page,"825731","pending");
  await expect(card(page,"825731")).toContainText("Lucía");
  await inspect(page,"bandeja");
  await action(page,"825731",t.accept);
  await expect(dialog(page).locator("input")).toHaveValue("15");
  await inspect(page,"aceptar");
  await page.keyboard.press("Escape");
  if (await dialog(page).isVisible()) await press(dialog(page).locator("header button"));
  await expect(dialog(page)).toBeHidden();
  await press(card(page,"825731").locator(".rp-unmapped").first());
  await expect(dialog(page)).toContainText("Hamburguesa de la casa");
  await press(dialog(page).locator("header button"));
  await inspect(page,"equivalencias");
  const map = (name:string)=>press(page.locator(".rp-card").filter({hasText:name}).getByRole("button",{name:t.mapLine}));
  await map("Hamburguesa de la casa");
  await dish(page,"Hamburguesa artesanal");
  await submit(page);
  await map("Queso costeño");
  await dialog(page).locator("select").last().selectOption({index:1});
  await submit(page);
  await expect(dialog(page)).toBeHidden();
  await expect(page.locator(".rp-card").filter({hasText:"Queso costeño"}).getByText(t.edit)).toBeVisible();
  await page.goto(inbox);
  await state(page,"825731","pending");
  await expect(card(page,"825731").locator(".rp-unmapped")).toHaveCount(1);
  await press(card(page,"825731").locator(".rp-unmapped"));
  await expect(dialog(page)).toContainText("Limonada de coco");
  await dish(page,"Limonada de coco");
  await submit(page);
  await expect(page.getByText(t.noMatches)).toBeVisible();
  await page.goto(inbox);
  await state(page,"825731","pending");
  const other=await context.newPage();
  await other.goto(inbox);
  await action(other,"825731",t.reject);
  await dialog(other).locator("select").selectOption("STORE_CLOSED");
  await page.bringToFront();
  await action(page,"825731",t.accept);
  await press(dialog(page).getByRole("button",{name:/20/}));
  await submit(page);
  await state(page,"825731","accepted");
  await other.bringToFront();
  await expect(dialog(other)).toContainText(t.conflict,{timeout:15000});
  await expect(dialog(other).locator("button[type=submit]")).toBeDisabled();
  await other.close();
  const kitchen=await context.newPage();
  await kitchen.goto("/operator/kitchen");
  await expect(kitchen.getByText(/Rappi #825731/i).first()).toBeVisible({timeout:15000});
  await page.bringToFront();
  await action(page,"825731",t.handoff);
  await expect(card(page,"825731")).toContainText("0375");
  await action(page,"825731",t.ready);
  await submit(page);
  await expect(card(page,"825731")).toHaveCount(0);
  await kitchen.bringToFront();
  await simulate("cancel","825731");
  const warning = kitchen.locator('aside[role="alert"]').filter({hasText:"825731"});
  await expect(warning).toContainText(t.stopPrep,{timeout:15000});
  await inspect(kitchen,"cocina-cancelacion",warning);
  await press(warning.getByRole("button",{name:t.ack}));
  await expect(warning).toBeHidden();
  await kitchen.goto("/operator/bar");
  const bar = kitchen.locator('aside[role="alert"]').filter({hasText:"825731"});
  await expect(bar).toContainText("Limonada de coco");
  await expect(bar).not.toContainText("Hamburguesa");
  await press(bar.getByRole("button",{name:t.ack}));
  await kitchen.close();
  await page.bringToFront();
  await state(page,"825731","cancelled");
  await action(page,"825731",t.ack);
  await simulate("bistro","825732");
  await state(page,"825732","pending");
  await action(page,"825732",t.reject);
  await dialog(page).locator("select").selectOption("ITEM_STOCKOUT");
  await press(dialog(page).getByRole("checkbox").first());
  await inspect(page,"rechazar");
  await submit(page);
  await expect(card(page,"825732")).toHaveCount(0);
  await simulate("bistro","825733");
  const where = (externalId:string)=>({storeKey_externalId:{storeKey,externalId}});
  await db.rappiOrder.update({where:where("825733"),data:{
    state:"taking",attempt:randomUUID(),attemptedAt:new Date(0),lastError:"rappi_uncertain",cookingMinutes:15,
  }});
  await page.reload();
  await state(page,"825733","take_review");
  await inspect(page,"revision");
  await action(page,"825733",t.check);
  await submit(page);
  await expect(page.locator(".rp-message")).toContainText(t.inconclusive);
  await action(page,"825733",t.yesTake);
  await submit(page);
  await state(page,"825733","accepted");
  await simulate("missing","825734");
  await press(page.locator('[data-state="unreadable"]').getByRole("button",{name:t.discard}));
  await submit(page);
  await expect(page.locator('[data-state="unreadable"]')).toHaveCount(0);
  await simulate("unreadable","825735");
  await action(page,"825735",t.reject);
  await dialog(page).locator("select").selectOption("POS_INTERNAL_ERROR");
  await submit(page);
  await expect(card(page,"825735")).toHaveCount(0);
  await simulate("bistro","825736");
  await db.rappiOrder.update({where:where("825736"),data:{deadlineAt:new Date(Date.now()+5000)}});
  await page.reload();
  await expect(banner).toContainText(t.soon);
  await state(page,"825736","expired");
  await expect(banner).toContainText(t.noticeExpired);
  await inspect(page,"vencido",card(page,"825736").locator(".rp-notice"));
  await action(page,"825736",t.ack);
  await expect(card(page,"825736")).toHaveCount(0,{timeout:10000});
  await press(page.getByRole("button",{name:t.history}));
  await state(page,"825736","expired");
  await state(page,"825732","rejected");
  await expect(card(page,"825732")).toContainText("Andrea");
  await state(page,"825731","cancelled");
  await state(page,"825735","rejected");
  await expect(page.locator('[data-state="discarded"]')).toHaveCount(1);
  await simulate("bistro","825739");
  await expect(banner).toBeVisible({timeout:10000});
  await press(banner.locator("a"));
  await expect(card(page,"825739").getByRole("button",{name:t.accept})).toBeVisible();
  await simulate("cancel","825739");
  await state(page,"825739","cancelled");
  await action(page,"825739",t.ack);
  await expect(card(page,"825739")).toHaveCount(0);
  await page.goto("/operator/ayuda/salon-y-pedidos/pedidos-de-rappi");
  await expect(page.locator('a[href="/operator/rappi/equivalencias"]').first()).toBeVisible();
  await db.restaurant.update({where:{id:restaurantId},data:{enabledModules:[]}});
  await page.goto("about:blank");
  const requests:string[]=[];
  page.on("request",req=>{if (req.url().includes("/api/operator/rappi")) requests.push(req.url());});
  await page.goto("/operator/tables");
  await page.waitForTimeout(1200);
  await expect(page.locator('a[href^="/operator/rappi"],.rp-banner,.rp-badge')).toHaveCount(0);
  await page.goto("/operator/ayuda/salon-y-pedidos");
  await expect(page.locator('a[href$="pedidos-de-rappi"]')).toHaveCount(0);
  expect(requests).toEqual([]);
  await db.rappiStore.update({where:{storeId},data:{enabled:false}});
  await db.restaurant.update({where:{id:restaurantId},data:{enabledModules:["rappi"]}});
  await page.goto("/operator/tables");
  await expect(page.locator('a[href^="/operator/rappi"],.rp-banner,.rp-badge')).toHaveCount(0);
  await page.waitForTimeout(600);
  expect(requests).toEqual([]);
  await db.rappiStore.update({where:{storeId},data:{enabled:true}});
});

test("Admin de comercio y plataforma sin secretos expuestos",async({page})=>{
  await login(page,"admin");
  await page.goto("/admin/restaurants/"+restaurantId+"#rappi");
  const panel=page.locator("#rappi");
  await expect(panel.locator('input[name="storeId"]')).toHaveValue(storeId);
  await inspect(page,"admin",panel);
  await press(panel.locator("summary"));
  await expect(panel.locator('input[name="general"]')).toHaveValue("");
  await panel.locator('input[name="cookingMinutes"]').fill("18");
  await press(panel.locator("button[type=submit]"));
  await expect(panel.getByRole("status")).toContainText(t.saved);
  expect((await db.rappiStore.findUniqueOrThrow({where:{storeId}})).cookingMinutes).toBe(18);
  expect(await page.content()).not.toContain(secret);
  await page.goto("/admin/configuracion#rappi");
  await expect(panel).toContainText(t.mock);
  await expect(panel.locator('input[type=password]')).toHaveCount(5);
  await inspect(page,"plataforma",panel);
  const eventKey = randomUUID();
  await panel.locator('input[name="NEW_ORDER"]').fill(eventKey);
  await press(panel.locator("button[type=submit]"));
  await expect(panel.getByRole("status")).toContainText(t.saved);
  await expect(panel.locator('input[name="NEW_ORDER"]')).toHaveValue("");
  expect(await page.content()).not.toContain(eventKey);
  await press(panel.locator('input[name="remove-NEW_ORDER"]'));
  await press(panel.locator("button[type=submit]"));
  await expect(panel.locator('input[name="remove-NEW_ORDER"]')).toHaveCount(0);
});

test("Dos pestañas confirman en paralelo y sólo una operación gana",async({page,context})=>{
  await login(page,"operator");
  await simulate("bistro","825737");
  const other = await context.newPage();
  const tabs=[page,other];
  const path="**/api/operator/rappi/orders/*";
  const release: (()=>void)[]=[];
  for (const tab of tabs) {
    await tab.goto(inbox);
    await state(tab,"825737","pending");
    await tab.route(path,async route=>{
      await new Promise<void>(resolve=>{
        release.push(resolve);
        if (release.length===2) release.forEach(done=>done());
      });
      await route.continue();
    });
  }
  await action(page,"825737",t.accept);
  await action(other,"825737",t.reject);
  await dialog(other).locator("select").selectOption("STORE_CLOSED");
  const statuses = tabs.map(tab=>tab.waitForResponse(r=>r.request().method()==="POST" && r.url().includes("/api/operator/rappi/orders/"),{timeout:15000}).then(r=>r.status()));
  await Promise.all(tabs.map(submit));
  expect((await Promise.all(statuses)).sort()).toEqual([200,409]);
  await expect.poll(async()=> (await Promise.all(tabs.map(tab=>tab.locator(".rp-message").textContent({timeout:5000})))).includes(t.conflict)).toBe(true);
  await other.close();
});

test("La pestaña de impresión recibe la comanda y el aviso de cancelación",async({page})=>{
  await db.restaurant.update({where:{id:restaurantId},data:{kitchenPrintEnabled:true}});
  await page.addInitScript(()=>{ window.print=()=>{ document.documentElement.dataset.printed="yes"; }; });
  await login(page,"operator");
  await page.goto("/operator/print/kitchen");
  await expect(page.getByText(es.opPrint.listening,{exact:true})).toBeVisible();
  await simulate("bistro","825738");
  await expect(page.getByTestId("rappi-alert")).toBeVisible({timeout:12000});
  const row=await db.rappiOrder.findFirstOrThrow({where:{storeKey,externalId:"825738"}});
  const res = await page.request.post("/api/operator/rappi/orders/"+row.id,{data:{action:"accept",minutes:15}});
  expect(res.status()).toBe(200);
  const ticket = page.locator("iframe[srcdoc]");
  await expect(ticket).toHaveAttribute("srcdoc",/RAPPI #825738/i,{timeout:12000});
  await simulate("cancel","825738");
  await expect(ticket).toHaveAttribute("srcdoc",/CANCELADO/,{timeout:8000});
  await expect(ticket).toHaveAttribute("srcdoc",/RAPPI #825738/i);
});


test("Al reconectar se recupera el pedido y se oye su primer recordatorio",async({page,context})=>{
  await page.addInitScript(()=>{
    const create=AudioContext.prototype.createOscillator;
    AudioContext.prototype.createOscillator=function(){
      document.documentElement.dataset.lastChime=String(performance.now());
      return create.call(this);
    };
  });
  await login(page,"operator");
  await page.goto(inbox);
  await expect(page.locator(".rp-page h1")).toBeVisible();
  await press(page.locator(".rp-page h1"));
  // Interrumpir sólo el flujo SSE del navegador. El simulador sigue enviando al servidor local.
  await context.setOffline(true);
  try { await simulate("bistro","825740"); } finally { await context.setOffline(false); }
  await state(page,"825740","pending");
  const last = ()=>page.evaluate(()=>Number(document.documentElement.dataset.lastChime || 0));
  await expect.poll(last,{timeout:16000}).toBeGreaterThan(0);
  const initial=await last();
  await expect.poll(last,{timeout:18500}).toBeGreaterThan(initial+12000);
  await simulate("cancel","825740");
  await state(page,"825740","cancelled");
  await action(page,"825740",t.ack);
  await expect(card(page,"825740")).toHaveCount(0,{timeout:12000});
});


test("Historial paginado, ventas, teclado y catálogos en inglés y portugués",async({page,context})=>{
  await login(page,"operator");
  await db.rappiOrder.createMany({data:Array.from({length:51},(_,i)=>({
    storeKey,externalId:String(600000+i),state:"rejected" as const,noticeAck:"rejected",actedBy:"Andrea",rejection:"STORE_CLOSED",
    createdAt:new Date(Date.now()-86400000),
  }))});
  await page.goto(inbox);
  await press(page.getByRole("button",{name:t.history}));
  await expect(page.getByTestId("rappi-order")).toHaveCount(50);
  await press(page.getByRole("button",{name:t.more,exact:true}));
  await expect(card(page,"600000")).toContainText("Andrea");
  await expect(card(page,"600050")).toContainText(t.STORE_CLOSED);
  await simulate("bistro","825741");
  // Un cambio en vivo no debe quitar la segunda página ya consultada.
  await state(page,"825741","pending");
  await expect(card(page,"600000")).toContainText("Andrea");
  for (const [locale,catalog] of [["en",en],["pt",pt]] as const) {
    await context.addCookies([{name:"MESAPAY_LOCALE",value:locale,url:base.href}]);
    await page.goto(inbox);
    await expect(page.locator(".rp-page h1")).toHaveText(catalog.rappi.inbox);
    await state(page,"825741","pending");
    const accept=card(page,"825741").getByRole("button",{name:catalog.rappi.accept,exact:true});
    if (test.info().project.name==="desktop") {
      const width=locale==="en"?1024:600;
      await page.setViewportSize({width,height:900});
      if (process.env.RAPPI_SHOTS) await page.screenshot({path:process.env.RAPPI_SHOTS+"/bandeja-"+locale+"-"+width+".png",
        scale:"css",animations:"disabled",style:"nextjs-portal{display:none!important}"});
      await accept.focus();
      await page.keyboard.press("Enter");
    } else await accept.tap();
    await expect(dialog(page)).toContainText(catalog.rappi.confirmAccept);
    await page.keyboard.press("Tab");
    await expect(dialog(page).locator(":focus")).toHaveCount(1);
    if (test.info().project.name==="desktop") await page.keyboard.press("Escape");
    else await press(dialog(page).locator("header button"));
    await expect(dialog(page)).toHaveCount(0);
    await page.goto("/operator/reports/ventas");
    const defs=page.locator(".mp-sales-definitions");
    await press(defs.locator("summary"));
    await expect(defs).toContainText(catalog.salesAnalysis.def.rappi.body);
  }
  await simulate("cancel","825741");
});

test("Busca, edita y quita una equivalencia de producto",async({page})=>{
  await login(page,"operator");
  const value="Café con leche";
  const res=await page.request.put("/api/operator/rappi/mappings",{data:{kind:"product",by:"name",value,menuItemId:menuId}});
  expect(res.ok()).toBe(true);
  await page.goto(inbox+"/equivalencias");
  await page.getByRole("searchbox",{name:t.search}).fill(value);
  const row=page.locator(".rp-card").filter({hasText:value});
  await expect(row).toHaveCount(1);
  await press(row.getByRole("button",{name:t.edit}));
  await dish(page,"Limonada de coco");
  await submit(page);
  await expect(row).toContainText("Limonada de coco");
  await press(row.getByRole("button",{name:t.remove}));
  await expect(dialog(page)).toContainText(t.removeHint);
  await submit(page);
  await expect(row).toHaveCount(0);
  expect(await db.rappiMapping.count({where:{restaurantId,value}})).toBe(0);
});

test("Conexiones del operador y renovación programada de SSE", async({page})=>{
  await login(page,"operator");
  await page.addInitScript(()=>{
    const channels:EventSource[]=[];
    window.EventSource=class extends EventSource{
      constructor(url:string|URL,opts?:EventSourceInit) {
        super(url,opts);
        if (!String(url).endsWith("/events")) return;
        channels.push(this);
        this.addEventListener("open",()=>document.documentElement.dataset.opens=String(Number(document.documentElement.dataset.opens||0)+1));
        this.addEventListener("error",()=>document.documentElement.dataset.errors=String(Number(document.documentElement.dataset.errors||0)+1));
      }
    };
    setInterval(()=>{
      if (!document.documentElement) return;
      document.documentElement.dataset.streams=String(channels.filter(c=>c.readyState===1).length);
      document.documentElement.dataset.starts=String(channels.length);
    },100);
  });
  await db.restaurant.update({where:{id:restaurantId},data:{kitchenPrintEnabled:true}});
  const measures=[];
  for (const enabled of [false,true]) {
    await page.goto("about:blank");
    await db.restaurant.update({where:{id:restaurantId},data:{enabledModules:enabled?["rappi"]:[]}});
    for(const screen of ["tables","kitchen","bar","serve","print/kitchen","rappi"]) {
      if(!enabled && screen==="rappi") continue;
      const path="/operator/"+screen;
      let requests=0;
      const count=(r:{url:()=>string})=>{if (r.url().endsWith("/events")) requests++;};
      page.on("request",count);
      await page.goto(path);
      await page.waitForTimeout(2000);
      page.off("request",count);
      const {streams,starts}=await page.evaluate(()=>({...document.documentElement.dataset}));
      measures.push({screen,enabled,requests,starts:Number(starts),open:Number(streams)});
      expect.soft(Number(streams),path).toBe(1);
      expect.soft(requests,path).toBe(1);
    }
  }
  await simulate("bistro","825750");
  await state(page,"825750","pending");
  await action(page,"825750",t.accept);
  const cycle=await page.evaluate(async text=>{
    const root=document.documentElement;
    let samples=0,disabled=0,warnings=0;
    const timer=setInterval(()=>{
      samples++;
      if(document.querySelector('dialog[open] button[type=submit]:disabled,.rp-decide button:disabled'))disabled++;
      if(document.body.innerText.includes(text))warnings++;
    },500);
    await new Promise(done=>setTimeout(done,70000));
    clearInterval(timer);
    return {samples,disabled,warnings,opens:Number(root.dataset.opens),errors:Number(root.dataset.errors)};
  },t.offline);
  if (process.env.RAPPI_METRICS) writeFileSync(process.env.RAPPI_METRICS+"-"+test.info().project.name+".json",JSON.stringify({measures,cycle}));
  expect(cycle.opens).toBeGreaterThan(1);
  expect(cycle.disabled).toBe(0);
  expect(cycle.warnings).toBe(0);
  await simulate("cancel","825750");
});


test("Idioma de la app fijado aun con navegador inglés",async({page})=>{
  await login(page,"operator");
  await page.goto(inbox);
  await expect(page.locator(".rp-page h1")).toHaveText(t.inbox);
});
test("Módulo apagado muestra 404 al entrar por enlace directo",async({page})=>{
  await login(page,"operator");
  await db.restaurant.update({where:{id:restaurantId},data:{enabledModules:[]}});
  try {
    const response=await page.goto(inbox);
    await expect(page.getByRole("heading",{name:"404"})).toBeVisible();
    await expect(page.locator(".rp-page,.rp-banner")).toHaveCount(0);
    if(process.env.RAPPI_METRICS) writeFileSync(process.env.RAPPI_METRICS+"-404-"+test.info().project.name+".json",
      JSON.stringify({http:response?.status(),heading:await page.getByRole("heading",{name:"404"}).textContent(),title:await page.title()}));
    await inspect(page,"apagado");
  } finally {
    await db.restaurant.update({where:{id:restaurantId},data:{enabledModules:["rappi"]}});
  }
});


test("Corte sostenido, reintento y versión fresca antes de confirmar",async({page})=>{
  await login(page,"operator");
  await simulate("bistro","825754");
  await page.goto(inbox);
  await state(page,"825754","pending");
  await action(page,"825754",t.accept);
  await page.route("**/api/operator/rappi/orders*",route=>route.abort());
  await simulate("cancel","825754");
  await expect(dialog(page)).toContainText(t.offline,{timeout:32000});
  await expect(dialog(page).locator("button[type=submit]")).toBeDisabled();
  const retry=dialog(page).getByRole("button",{name:t.retry});
  expect(await retry.evaluate(button=>button.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
  await inspect(page,"sin-conexion");
  await page.unroute("**/api/operator/rappi/orders*");
  await press(retry);
  await expect(dialog(page)).toContainText(t.conflict);
  await expect(dialog(page).locator("button[type=submit]")).toBeDisabled();
});
test("Decisión de otra terminal, acuse persistente y cancelación posterior",async({page,context})=>{
  await login(page,"operator");
  await page.goto(inbox);
  const api="/api/operator/rappi/orders/";
  const another=randomUUID();
  const decide=async(id:string,action:object)=>{
    const row=await db.rappiOrder.findFirstOrThrow({where:{storeKey,externalId:id}});
    const res=await page.request.post(api+row.id,{data:action,headers:{"X-Rappi-Device":another}});
    expect(res.status()).toBe(200);
  };
  for (const id of ["825760","825761"]) await simulate("bistro",id);
  await state(page,"825761","pending");
  await decide("825760",{action:"accept",minutes:15});
  await decide("825761",{action:"reject",rejection:{reason:"STORE_CLOSED",additional_info:{}}});
  await page.reload();
  await state(page,"825760","accepted");
  await state(page,"825761","rejected");
  const notice=card(page,"825761").locator(".rp-notice");
  await expect(notice).toContainText(t.STORE_CLOSED);
  await expect(notice).toContainText("Andrea");
  await expect(notice.locator("time")).toBeVisible();
  await inspect(page,"decisiones");
  const other=await context.newPage();
  await other.goto(inbox);
  await state(other,"825761","rejected");
  await action(other,"825761",t.ack);
  await expect(card(other,"825761")).toHaveCount(0);
  await other.close();
  await page.bringToFront();
  await expect(card(page,"825761")).toHaveCount(0,{timeout:10000});
  await action(page,"825760",t.ack);
  await expect(card(page,"825760").locator(".rp-notice")).toHaveCount(0);
  await expect(card(page,"825760").getByRole("button",{name:t.ready})).toBeVisible();
  await simulate("cancel","825760");
  await state(page,"825760","cancelled");
  await expect(page.getByTestId("rappi-alert")).toContainText("825760");
  await inspect(page,"cancelado");
  await action(page,"825760",t.ack);
  await expect(card(page,"825760")).toHaveCount(0);
});
test("Audio suspendido y cancelación prohibida en cocina",async({page})=>{
  await page.addInitScript(()=>{
    Object.defineProperty(AudioContext.prototype,"state",{get:()=>"suspended"});
    AudioContext.prototype.resume=()=>Promise.reject(new Error("autoplay"));
  });
  await login(page,"operator");
  await simulate("bistro","825752");
  await simulate("bistro","825753");
  const row=await db.rappiOrder.findFirstOrThrow({where:{storeKey,externalId:"825752"}});
  expect((await page.request.post("/api/operator/rappi/orders/"+row.id,{data:{action:"accept",minutes:15}})).ok()).toBe(true);
  const cancellations=page.waitForResponse(r=>r.url().endsWith("/api/operator/rappi/cancellations") && r.ok());
  await page.goto("/operator/kitchen");
  const heading=page.getByText(/Rappi #825752/i).first();
  await expect(heading).toBeVisible();
  const alerts=page.locator('aside[role=alert]').getByRole("button",{name:t.ack,exact:true});
  // Las cancelaciones locales de cocina tienen su propio acuse, que llega tras la hidratación.
  const {cancellations:previous}=await (await cancellations).json();
  const count=previous.filter((c:{order:{items:{station:string}[]}})=>c.order.items.some(i=>i.station==="kitchen")).length;
  await expect(alerts).toHaveCount(count);
  for(let n=count;n>0;n--) await press(alerts.first());
  await expect(alerts).toHaveCount(0);
  await expect.soft(page.getByRole("button",{name:es.kitchen.cancel,exact:true})).toHaveCount(0);
  await expect.soft(page.getByText(es.kitchen.soundOn,{exact:true})).toHaveCount(0);
  await expect.soft(page.getByText(t.soundBlocked,{exact:true})).toHaveCount(1);
  await inspect(page,"cocina-audio");
  await inspect(page,"cocina-protegida",heading);
  expect(await heading.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  await expect(heading.locator("xpath=ancestor::li[1]")).toContainText(t.kitchenManaged);
  await page.goto(inbox);
  await expect(page.locator(".rp-sound")).toHaveAccessibleName(t.soundBlocked);
  await inspect(page,"audio-bloqueado");
  await simulate("cancel","825752");
  await simulate("cancel","825753");
});

test("El aviso repite sólo tres veces y sigue visible",async({page})=>{
  await page.addInitScript(()=>{
    const create=AudioContext.prototype.createOscillator;
    AudioContext.prototype.createOscillator=function(){
      const root=document.documentElement;
      root.dataset.beeps=String(Number(root.dataset.beeps||0)+1);
      return create.call(this);
    };
    const interval=window.setInterval.bind(window);
    window.setInterval=((handler:TimerHandler,ms:number,...args:unknown[])=>interval(handler,ms===15000?1400:ms,...args)) as typeof window.setInterval;
  });
  await login(page,"operator");
  await page.goto(inbox);
  await press(page.locator(".rp-page h1"));
  await simulate("bistro","825765");
  const beeps=()=>page.evaluate(()=>Number(document.documentElement.dataset.beeps||0));
  await expect.poll(beeps,{timeout:15000}).toBeGreaterThanOrEqual(12);
  await page.waitForTimeout(2200);
  expect(await beeps()).toBe(12);
  await expect(page.getByTestId("rappi-alert")).toBeVisible();
  await simulate("cancel","825765");
});
test("Importes de dos platos, búsqueda y preselección en carta grande",async({page})=>{
  await login(page,"operator");
  const {categoryId}=await db.menuItem.findUniqueOrThrow({where:{id:menuId}});
  await db.menuItem.createMany({data:Array.from({length:300},(_,n)=>({restaurantId,categoryId,name:"Especial de la casa "+(n+1),priceCents:3250000}))});
  await db.rappiMapping.deleteMany({where:{restaurantId}});
  await simulate("double","825751");
  await page.goto(inbox);
  const row=card(page,"825751");
  await state(page,"825751","pending");
  await expect.soft(row.locator(".rp-sub .rp-money")).toContainText(/7[.,]000/);
  await expect.soft(row.locator(".rp-totals")).not.toContainText(t.tip);
  await expect.soft(row.locator(".rp-totals")).not.toContainText(t.shipping);
  await expect.soft(row.locator(".rp-totals")).toContainText(/72[.,]000/);
  await expect(row.locator(".rp-extras")).toContainText(t.outsideTotal);
  await inspect(page,"importes",row.locator(".rp-totals"));
  await press(row.getByRole("button",{name:t.lineDetails}));
  await expect(row.locator(".rp-lines")).toHaveCount(0);
  await expect(row.getByRole("button",{name:t.accept,exact:true})).toBeVisible();
  await inspect(page,"compacto");
  await press(row.getByRole("button",{name:t.lineDetails}));
  // El adicional sigue sin padre. Ofrecer primero el plato correspondiente.
  await press(row.locator(".rp-sub .rp-unmapped").first());
  await expect(dialog(page)).toContainText(t.firstMap);
  await expect(dialog(page)).toContainText("Hamburguesa de la casa");
  await dialog(page).getByRole("searchbox").fill("casa 298",{timeout:3000});
  await expect(dialog(page).locator(".rp-results button")).toHaveCount(1);
  await inspect(page,"buscador");
  await press(dialog(page).getByRole("button",{name:"Especial de la casa 298",exact:true}));
  await submit(page);
  await expect(dialog(page)).toBeHidden();
  await expect(page.locator(".rp-card").filter({hasText:"Especial de la casa 298"})).toHaveCount(1);
  await simulate("cancel","825751");
});

test("Al cambiar de subestación el canal compartido deja de imprimir la anterior",async({page})=>{
  await db.restaurant.update({where:{id:restaurantId},data:{barPrintEnabled:true,barSubStations:["Jugos","Café"]}});
  await login(page,"operator");
  await page.addInitScript(()=>{
    window.EventSource=class extends EventSource{
      constructor(url:string|URL,options?:EventSourceInit) {
        super(url,options);
        if(!String(url).endsWith("/events"))return;
        window.addEventListener("test-ticket",event=>{
          if(this.readyState!==1)return;
          const sub=(event as CustomEvent).detail;
          const data=JSON.stringify({type:"ticket.printable",station:"bar",roundId:"prueba-"+sub,barSubStation:sub});
          this.dispatchEvent(new MessageEvent("message",{data}));
        });
      }
    };
  });
  const tickets:string[]=[];
  await page.route("**/api/operator/print/ticket?*",route=>{
    tickets.push(new URL(route.request().url()).searchParams.get("barSubStation")!);
    return route.fulfill({status:404});
  });
  await page.goto("/operator/print/bar?sub=Jugos");
  await expect(page.getByText(es.opPrint.listening,{exact:true})).toBeVisible();
  await press(page.getByRole("link",{name:"Café",exact:true}));
  await expect(page.locator("span").filter({hasText:/^Café$/}).first()).toBeVisible();
  await page.evaluate(()=>{
    for(const detail of ["Jugos","Café"]) window.dispatchEvent(new CustomEvent("test-ticket",{detail}));
  });
  await expect.poll(()=>tickets).toEqual(["Café"]);
});
