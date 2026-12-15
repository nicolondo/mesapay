import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { POST as requestLink } from "@/app/api/tenant/[slug]/diner/magic-link/route";
import { POST as login } from "@/app/api/tenant/[slug]/diner/login/route";
import { POST as password } from "@/app/api/tenant/[slug]/diner/password/route";
import { POST as register } from "@/app/api/tenant/[slug]/diner/register/route";
import { POST as newOrder } from "@/app/api/tenant/[slug]/orders/route";
import { POST as identify } from "@/app/api/tenant/[slug]/orders/[orderId]/identify/route";
import { POST as selectCustomer } from "@/app/api/operator/orders/[id]/customer/route";
import { DELETE as remove } from "@/app/api/operator/orders/[id]/discount/route";
import { createDinerSession, getDiner } from "@/lib/dinerSession";
import { consumeDinerLink, verifiedCustomers } from "@/lib/verifiedDinerCustomer";
import { grantGuestAccess } from "@/lib/guestAccess";
import { loadBillingCustomerPage } from "@/lib/billingCustomerListQueries";
import { DEFAULT_CUSTOMER_LIST_PARAMS } from "@/lib/billingCustomerList";
import { readLiveOrderTotals, syncOrderSubtotalFromLiveItems, recomputeOrderTotalsInTx } from "@/lib/orderTotals";
import { issueSimpleInvoice } from "@/lib/simpleInvoice";
import { loadPrebill } from "@/lib/print/prebillData";
import { saleLines } from "@/lib/dian/discountedLines";
import { tipBaseOfSale } from "@/lib/tipBase";
import { tipCentsFor } from "@/lib/tips";

const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(url.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(url.pathname)) {
  throw new Error("Isolated local database required");
}
const send = vi.hoisted(() => vi.fn());
const jar = new Map<string, string>();
const slug = "benefit-" + randomUUID();
const scope = { restaurantId: "", staff: false };
let tableId: string;
let otherId: string;
const items: { menuItemId: string; qty: number }[] = [];
vi.mock("@/lib/mailer", () => ({ sendMagicLinkEmail: send, sendWelcomeEmail: async () => false }));
vi.mock("@/lib/events", () => ({ publishOrderEvent: vi.fn() }));
vi.mock("@/lib/orderReviewNotify", () => ({ notifyMeserosIfReviewNeeded: vi.fn() }));
vi.mock("@/lib/kds/autoFireTickets", () => ({ notifyAutoFiredTickets: vi.fn() }));
vi.mock("@/lib/print/invoiceQueue", () => ({ enqueueInvoicePrintSafe: vi.fn() }));
vi.mock("@/lib/activeRestaurant", () => ({
  getActiveContext: async () => scope.staff ? { restaurantId: scope.restaurantId, session: { user: { role: "operator" } } } : null,
  getActiveRestaurantId: async () => scope.restaurantId,
}));
vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: "test", role: "operator" } }) }));
vi.mock("next-intl/server", () => ({ getLocale: async () => "es" }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (key: string) => ({ value: jar.get(key) }),
    getAll: () => Array.from(jar, ([name, value]) => ({ name, value })),
    set: (key: string, value: string) => jar.set(key, value),
  }),
}));

beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", randomUUID());
  const { id: restaurantId } = await db.restaurant.create({ data: {
    slug, name: "Descuento", salesTaxKind: "inc", salesTaxPct: 8, invoicePrefix: "BEN", invoiceNextNumber: 1,
  } });
  scope.restaurantId = restaurantId;
  otherId = (await db.restaurant.create({ data: { slug: slug + "-other", name: "Otro" } })).id;
  tableId = (await db.table.create({ data: { restaurantId, number: 4, qrToken: randomUUID() } })).id;
  const category = await db.category.create({ data: { restaurantId, label: "Postres", slug, prepStation: "counter" } });
  for (const priceCents of [123456, 78913]) {
    const item = await db.menuItem.create({ data: { name: String(priceCents), restaurantId, categoryId: category.id, priceCents } });
    items.push({ menuItemId: item.id, qty: items.length + 1 });
  }
});
beforeEach(async () => {
  scope.staff = false;
  jar.clear();
  await grantGuestAccess({ restaurantId: scope.restaurantId, tableId });
  send.mockReset().mockResolvedValue(true);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await db.restaurant.deleteMany({ where: { slug: { in: [slug, slug + "-other"] } } });
  await db.$disconnect();
});

function req(path: string, body: object, method = "POST") {
  return new Request("http://localhost/api/" + path, {
    method, headers: { "x-real-ip": randomUUID() }, body: JSON.stringify(body),
  });
}
const params = { params: Promise.resolve({ slug }) };
let counter = 100000;
async function fixture(discountBps = 1250, selfService = false) {
  const docNumber = String(++counter);
  return db.billingCustomer.create({ data: {
    restaurantId: scope.restaurantId, customerName: "Cliente", docType: "CC", docNumber, selfService,
    email: docNumber + "@example.test", discountBps, discountEnabled: discountBps > 0,
  } });
}
async function manual(customer: Awaited<ReturnType<typeof fixture>>) {
  const res = await register(req(`tenant/${slug}/diner/register`, {
    name: "Cliente", email: customer.email, cedula: customer.docNumber, password: "clave-prueba",
  }), params);
  expect(res.status).toBe(200);
}
async function issue(identifier: string) {
  const res = await requestLink(req(`tenant/${slug}/diner/magic-link`, { identifier }), params);
  expect(res.status).toBe(200);
  return send.mock.calls.at(-1)![1].split("/").at(-1) as string;
}
async function redeem(token: string) {
  const account = await consumeDinerLink(scope.restaurantId, token);
  expect(account).not.toBeNull();
  await createDinerSession(account!);
  return db.diner.findUniqueOrThrow({ where: { id: account!.id } });
}
async function order(orderId?: string) {
  const response = await newOrder(req(`tenant/${slug}/orders`, { tableId, items, orderId }), params);
  expect(response.status).toBe(200);
  const body = await response.json();
  return db.order.findUniqueOrThrow({ where: { id: body.orderId } });
}
async function staff(id: string, customerId?: string) {
  scope.staff = true;
  try {
    const context = { params: Promise.resolve({ id }) };
    const response = customerId
      ? await selectCustomer(req(`operator/orders/${id}/customer`, { billingCustomerId: customerId }), context)
      : await remove(req(`operator/orders/${id}/discount`, {}, "DELETE"), context);
    expect(response.status).toBe(200);
  } finally { scope.staff = false; }
  return db.order.findUniqueOrThrow({ where: { id } });
}

it("registro y emisión no acreditan el buzón; el canje es único, del comercio y visible en Clientes", async () => {
  const customer = await fixture();
  await manual(customer);
  const token = await issue(customer.email);
  const before = await order();
  expect(before.discountCents).toBe(0);
  expect(await db.diner.findUnique({ where: { id: before.dinerId! } })).toMatchObject({
    billingCustomerId: null, emailVerifiedAt: null,
  });
  expect(await consumeDinerLink(otherId, token)).toBeNull();
  const diner = await redeem(token);
  expect(diner.billingCustomerId).toBe(customer.id);
  expect(diner.emailVerifiedAt).toBeInstanceOf(Date);
  expect(await consumeDinerLink(scope.restaurantId, token)).toBeNull();
  expect(await verifiedCustomers(db, otherId, { dinerId: diner.id })).toHaveLength(0);
  const list = await loadBillingCustomerPage(scope.restaurantId, DEFAULT_CUSTOMER_LIST_PARAMS, { includeDinerLink: true });
  expect(list.rows.find(c => c.id === customer.id)?.dinerLinked).toBe(true);
  const res = await identify(req(`tenant/${slug}/orders/${before.id}/identify`, {}), {
    params: Promise.resolve({ slug, orderId: before.id }),
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ discountPct: 12.5 });
});

it("D: el primer canje revoca el prerregistro, su contraseña y un login todavía en curso", async () => {
  const c = await fixture(2000);
  await manual(c);
  const before = await db.diner.findFirstOrThrow({ where: { restaurantId: scope.restaurantId, email: c.email } });
  const attacker = new Map(jar);
  const credentials = { identifier: c.email, password: "clave-prueba" };
  expect((await login(req("login", credentials), params)).status).toBe(200);
  jar.clear();
  await grantGuestAccess({ restaurantId: scope.restaurantId, tableId });
  const diner = await redeem(await issue(c.email));
  const bill = await order();
  expect(bill.discountBps).toBe(2000);
  expect(await db.dinerSession.count({ where: { dinerId: diner.id, revokedAt: null } })).toBe(1);
  expect(await createDinerSession(before)).toBeNull();
  jar.clear();
  for (const [name, value] of attacker) jar.set(name, value);
  expect(await getDiner(scope.restaurantId)).toBeNull();
  expect((await identify(req("identify", {}), { params: Promise.resolve({ slug, orderId: bill.id }) })).status).toBe(401);
  expect((await password(req("password", { newPassword: "clave-ajena" }), params)).status).toBe(401);
  expect(await order()).toMatchObject({ dinerId: null, discountCents: 0 });
  jar.clear();
  expect((await login(req("login", credentials), params)).status).toBe(401);
  expect(await getDiner(scope.restaurantId)).toBeNull();
});

it("conserva la clave posterior al canje al vincular una ficha nueva, pero rompe la prueba al cambiar el correo", async () => {
  const c = await fixture(1250, true);
  await manual(c);
  const first = await redeem(await issue(c.email));
  expect(first.billingCustomerId).toBeNull();
  const newPassword = "clave-del-titular";
  expect((await password(req("password", { newPassword }), params)).status).toBe(200);
  await db.billingCustomer.update({ where: { id: c.id }, data: { selfService: false } });
  expect((await redeem(await issue(c.email))).billingCustomerId).toBe(c.id);
  expect((await login(req("login", { identifier: c.email, password: newPassword }), params)).status).toBe(200);
  const changed = await db.diner.update({ where: { id: first.id }, data: { email: "cambio@example.test" } });
  expect(changed).toMatchObject({ emailVerifiedAt: null, billingCustomerId: null, verifiedCustomerHash: null });
  expect(await getDiner(scope.restaurantId)).toBeNull();
  expect((await order()).discountCents).toBe(0);
});

it("el canje excluye autoservicio, ambigüedad y documentos incompatibles", async () => {
  for (const kind of ["self", "ambiguous", "document"]) {
    const c = await fixture(1250, kind === "self");
    await manual(c);
    const token = await issue(c.email);
    if (kind === "ambiguous") {
      const extra = await fixture();
      await db.billingCustomer.update({ where: { id: extra.id }, data: { email: c.email.toUpperCase() } });
    }
    if (kind === "document") await db.billingCustomer.update({ where: { id: c.id }, data: { docNumber: "990001" } });
    expect((await redeem(token)).billingCustomerId).toBeNull();
    expect((await order()).discountCents).toBe(0);
  }
});

it("no canjea un enlace emitido a un correo anterior", async () => {
  const c = await fixture();
  const token = await issue(c.email);
  await db.diner.updateMany({ where: { restaurantId: scope.restaurantId, email: c.email }, data: { email: "otro@example.test" } });
  expect(await consumeDinerLink(scope.restaurantId, token)).toBeNull();
});

it("lee la tasa vigente al abrir, conserva la pactada en rondas y elige el mayor sin sumar", async () => {
  const c = await fixture();
  const diner = await redeem(await issue(c.email));
  const first = await order();
  expect(first).toMatchObject({ discountBps: 1250, discountBillingCustomerId: c.id });
  await db.billingCustomer.update({ where: { id: c.id }, data: { discountEnabled: false } });
  expect((await order()).discountCents).toBe(0);
  expect((await order(first.id)).discountBps).toBe(1250);
  await db.billingCustomer.update({ where: { id: c.id }, data: { discountEnabled: true, discountBps: 2000 } });
  await db.dinerDiscount.create({ data: { dinerId: diner.id, percent: 15, active: true } });
  expect(await order()).toMatchObject({ discountBps: 2000, discountBillingCustomerId: c.id });
  await db.dinerDiscount.update({ where: { dinerId: diner.id }, data: { percent: 25 } });
  expect(await order()).toMatchObject({ discountPct: 25, discountBillingCustomerId: null, discountBps: null });
});

it("revalida correo, documento y unicidad; el borrado desvincula", async () => {
  const c = await fixture();
  const diner = await redeem(await issue(c.email));
  for (const data of [{ email: "nuevo@example.test" }, { email: c.email, docNumber: "888888" }, { docNumber: c.docNumber, selfService: true }]) {
    await db.billingCustomer.update({ where: { id: c.id }, data });
    expect((await order()).discountCents).toBe(0);
  }
  await db.billingCustomer.update({ where: { id: c.id }, data: { selfService: false } });
  const extra = await fixture();
  await db.billingCustomer.update({ where: { id: extra.id }, data: { email: c.email } });
  expect((await order()).discountCents).toBe(0);
  await db.billingCustomer.delete({ where: { id: c.id } });
  expect((await db.diner.findUniqueOrThrow({ where: { id: diner.id } })).billingCustomerId).toBeNull();
  expect((await order()).discountCents).toBe(0);
});

it("en mostrador aplica solo la ficha local aunque otro restaurante registre el mismo buzón", async () => {
  const c = await fixture();
  await db.billingCustomer.create({ data: {
    restaurantId: otherId, customerName: "Otro", docType: c.docType, docNumber: c.docNumber,
    email: c.email, discountEnabled: true, discountBps: 3000, selfService: false,
  } });
  const where = { id: scope.restaurantId };
  await db.restaurant.update({ where, data: { serviceMode: "counter" } });
  try {
    await redeem(await issue(c.email));
    expect(await order()).toMatchObject({ discountBillingCustomerId: c.id, discountBps: 1250 });
  } finally {
    await db.restaurant.update({ where, data: { serviceMode: "table" } });
  }
});

it("un enlace antiguo permite entrar pero no demuestra el buzón", async () => {
  const c = await fixture();
  const token = await issue(c.email);
  await db.dinerMagicLink.updateMany({
    where: { diner: { restaurantId: scope.restaurantId, email: c.email } }, data: { recipientHash: null },
  });
  expect(await redeem(token)).toMatchObject({ emailVerifiedAt: null, billingCustomerId: null });
  expect((await order()).discountCents).toBe(0);
});

it("invalida el documento cambiado incluso si el comensal no tiene cédula", async () => {
  const c = await fixture();
  const token = await issue(c.email);
  await db.diner.updateMany({ where: { restaurantId: scope.restaurantId, email: c.email }, data: { cedula: null } });
  expect((await redeem(token)).billingCustomerId).toBe(c.id);
  await db.billingCustomer.update({ where: { id: c.id }, data: { docNumber: "999888" } });
  expect((await order()).discountCents).toBe(0);
});

it("el personal puede quitarlo y elegir otro cliente, sin reinstalarlo en la siguiente ronda", async () => {
  const c = await fixture();
  await redeem(await issue(c.docNumber));
  const first = await order();
  expect(await staff(first.id)).toMatchObject({ discountBps: null, discountCents: 0 });
  expect((await order(first.id)).discountCents).toBe(0);
  const other = await fixture(1000);
  expect(await staff(first.id, other.id)).toMatchObject({ discountBps: 1000, discountBillingCustomerId: other.id });
});

it.each([1000, 1250, 2000, 3333, 0, 10000])("personal y comensal coinciden al centavo con %i bps", async (bps) => {
  const c = await fixture(bps);
  const plain = await order();
  const selected = await staff(plain.id, c.id);
  await redeem(await issue(c.email));
  const automatic = await order();
  const fields = ["subtotalCents", "discountCents", "discountPct", "discountBps", "discountBillingCustomerId",
    "taxCents", "tipCents", "totalCents"] as const;
  for (const key of fields) expect(automatic[key]).toEqual(selected[key]);
  for (const bill of [automatic, selected]) {
    expect((await syncOrderSubtotalFromLiveItems(bill.id)).changed).toBe(false);
    expect((await readLiveOrderTotals(bill.id))?.discountCents).toBe(bill.discountCents);
  }
  if (bps !== 1250) return;
  async function pay(bill: typeof automatic) {
    const lines = await db.orderItem.findMany({ where: { orderId: bill.id }, orderBy: { id: "asc" } });
    const sale = saleLines(lines, { kind: "inc", pct: 8 }, bill.discountCents);
    const base = tipBaseOfSale(sale);
    const tipCents = tipCentsFor(bill.totalCents, 10, base);
    const prebill = await loadPrebill({ restaurantId: scope.restaurantId, orderId: bill.id });
    if (!prebill.ok) throw new Error(prebill.reason);
    await db.payment.create({ data: { orderId: bill.id, method: "demo_card", status: "approved",
      amountCents: bill.totalCents + tipCents, tipCents } });
    await db.$transaction(tx => recomputeOrderTotalsInTx(tx, bill.id));
    const issued = await issueSimpleInvoice({ orderId: bill.id, tenantId: scope.restaurantId });
    if (!issued.ok) throw new Error("invoice");
    const { subtotalCents, discountCents, discountPct, discountInLines, taxCents, taxByKind,
      embeddedBaseCents, embeddedTaxCents, totalCents, tipCents: tip } = issued.snapshot;
    return { sale, base, tipCents, prebill: [prebill.data.discountPct, prebill.data.discountCents],
      subtotalCents, discountCents, discountPct, discountInLines, taxCents, taxByKind,
      embeddedBaseCents, embeddedTaxCents, totalCents, tip };
  }
  const actual = await pay(automatic);
  expect(actual).toEqual(await pay(selected));
  expect(actual).toMatchObject({ discountPct: 12.5, tip: actual.tipCents, prebill: [12.5, automatic.discountCents] });
  expect(actual.embeddedTaxCents).toBeGreaterThan(0);
  await db.billingCustomer.update({ where: { id: c.id }, data: { discountBps: 1000 } });
  expect((await syncOrderSubtotalFromLiveItems(automatic.id)).changed).toBe(false);
});
