import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { POST as requestLink } from "@/app/api/tenant/[slug]/diner/magic-link/route";
import { POST as login } from "@/app/api/tenant/[slug]/diner/login/route";
import { POST as password } from "@/app/api/tenant/[slug]/diner/password/route";
import { POST as register } from "@/app/api/tenant/[slug]/diner/register/route";
import { POST as newOrder } from "@/app/api/tenant/[slug]/orders/route";
import { POST as identify } from "@/app/api/tenant/[slug]/orders/[orderId]/identify/route";
import { DELETE as forget } from "@/app/api/operator/orders/[id]/identify/route";
import { POST as cancel } from "@/app/api/operator/payments/[id]/cancel-request/route";
import { POST as closeTerminal } from "@/app/api/operator/payments/[id]/terminal-attempt/route";
import { POST as external } from "@/app/api/operator/payments/[id]/settle-external-terminal/route";
import { POST as pickup } from "@/app/api/tenant/[slug]/pickup/orders/route";
import { processKushkiWebhook } from "@/lib/payments/webhookHandler";
import { loadOrderReview } from "@/lib/orderReview";
import { computeDiscountCents } from "@/lib/discountMath";
import { recomputeOrderLinesInTx } from "@/lib/orders";
import { moveItemsToTableInTx, moveItemsFailed } from "@/lib/orders/moveItems";
import { POST as selectCustomer, DELETE as abandon } from "@/app/api/operator/orders/[id]/customer/route";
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
vi.mock("@/lib/mailer", () => ({ sendMagicLinkEmail: send, sendWelcomeEmail: async () => false, welcomeIfFirstTime: async () => {} }));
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
  vi.stubEnv("ALLOW_DEMO_PAYMENTS", "true");
  vi.stubEnv("AUTH_SECRET", randomUUID());
  const { id: restaurantId } = await db.restaurant.create({ data: {
    slug, name: "Descuento", pickupEnabled: true, salesTaxKind: "inc", salesTaxPct: 8, invoicePrefix: "BEN", invoiceNextNumber: 1,
  } });
  scope.restaurantId = restaurantId;
  otherId = (await db.restaurant.create({ data: { slug: slug + "-other", name: "Otro" } })).id;
  tableId = (await db.table.create({ data: { restaurantId, number: 4, qrToken: randomUUID() } })).id;
  const category = await db.category.create({ data: { restaurantId, label: "Postres", slug, prepStation: "counter" } });
  for (const priceCents of [123457, 78913]) {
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
async function order(orderId?: string, lines = items) {
  const response = await newOrder(req(`tenant/${slug}/orders`, { tableId, items: lines, orderId }), params);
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
    if (customerId) {
      const { discount } = await response.json();
      const c = await db.billingCustomer.findUniqueOrThrow({ where: { id: customerId } });
      if (discount.applied) expect(discount.discountPct).toBe(c.discountBps / 100);
    }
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
  let selected = await staff(plain.id, c.id);
  await redeem(await issue(c.email));
  let automatic = await order();
  const fields = ["subtotalCents", "discountCents", "discountPct", "discountBps", "discountBillingCustomerId",
    "taxCents", "tipCents", "totalCents"] as const;
  for (const key of fields) expect(automatic[key]).toEqual(selected[key]);
  for (const bill of [automatic, selected]) {
    expect((await syncOrderSubtotalFromLiveItems(bill.id)).changed).toBe(false);
    expect((await readLiveOrderTotals(bill.id))?.discountCents).toBe(bill.discountCents);
  }
  for (const bill of [automatic, selected]) {
    await order(bill.id, [items[0]]);
    await db.orderItem.create({ data: {
      orderId: bill.id, nameSnapshot: "Servicio", qty: 1, priceCentsSnapshot: 50_000, taxKind: "iva", taxPct: 19,
    } });
    const live = await db.$transaction(tx => recomputeOrderLinesInTx(tx, bill.id));
    expect(live.taxCents).toBe(9500);
    expect(live.discountCents).toBe(computeDiscountCents(live.subtotalCents, bps / 100));
    expect((await syncOrderSubtotalFromLiveItems(bill.id)).changed).toBe(false);
    if (bill.id === automatic.id) automatic = live;
    else selected = live;
  }
  async function pay(bill: typeof automatic) {
    const lines = await db.orderItem.findMany({ where: { orderId: bill.id }, orderBy: { id: "asc" } });
    const sale = saleLines(lines, { kind: "inc", pct: 8 }, bill.discountCents);
    const base = tipBaseOfSale(sale);
    const tipCents = tipCentsFor(bill.totalCents, 10, base);
    const prebill = await loadPrebill({ restaurantId: scope.restaurantId, orderId: bill.id });
    if (!prebill.ok) throw new Error(prebill.reason);
    const half = Math.floor(bill.totalCents / 2);
    await db.payment.create({ data: { orderId: bill.id, method: "cash", status: "approved", amountCents: half } });
    expect((await db.$transaction(tx => recomputeOrderTotalsInTx(tx, bill.id))).fullyPaid).toBe(false);
    await db.payment.create({ data: { orderId: bill.id, method: "demo_card", status: "approved",
      amountCents: bill.totalCents - half + tipCents, tipCents } });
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
  const pct = bps ? bps / 100 : null;
  expect(actual).toMatchObject({ discountPct: pct, tip: actual.tipCents, prebill: [pct, automatic.discountCents] });
  if (bps === 1250) expect(actual.embeddedTaxCents).toBeGreaterThan(0);
  await db.billingCustomer.update({ where: { id: c.id }, data: { discountBps: 1000 } });
  expect((await syncOrderSubtotalFromLiveItems(automatic.id)).changed).toBe(false);
});

async function leaveCheckout(id: string, key?: string | null) {
  const request = req("customer", {}, "DELETE");
  if (key) request.headers.set("x-checkout-discount-key", key);
  scope.staff = true;
  try {
    const response = await abandon(request, { params: Promise.resolve({ id }) });
    expect(response.status).toBe(200);
    return (await response.json()).reverted;
  } finally { scope.staff = false; }
}

const failures = ["webhook", "terminal-attempt", "settle-external-terminal", "cancel-request", "checkout"] as const;
async function failedCharge(bill: Awaited<ReturnType<typeof order>>, path: typeof failures[number]) {
  if (path === "checkout") return leaveCheckout(bill.id, bill.checkoutDiscountKey);
  const method = path === "cancel-request" ? "cash" : path === "settle-external-terminal" ? "external_terminal" : "kushki_card_terminal";
  const { id } = await db.payment.create({ data: { method, orderId: bill.id, amountCents: bill.totalCents, status: "pending" } });
  await db.order.update({ where: { id: bill.id }, data: { status: "paying" } });
  const context = { params: Promise.resolve({ id }) };
  if (path === "webhook") {
    expect(await processKushkiWebhook({
      eventId: randomUUID(), type: "terminal.declined", paymentId: id, restaurantId: scope.restaurantId,
    })).toMatchObject({ status: "ok" });
  } else if (path === "terminal-attempt") {
    await db.financialOperation.create({ data: { key: "terminal:" + id, paymentId: id, kind: "terminal",
      amountCents: bill.totalCents, answeredAt: new Date(), answerCode: "rejected" } });
    try {
      expect((await closeTerminal(req(path, { action: "cancel", confirmed: true }), context)).status).toBe(200);
    } finally {
      await db.financialOperation.deleteMany({ where: { paymentId: id } });
    }
  } else if (path === "settle-external-terminal") {
    expect((await external(req(path, { action: "decline" }), context)).status).toBe(200);
  } else {
    expect((await cancel(req(path, {}), context)).status).toBe(200);
  }
  expect((await db.payment.findUniqueOrThrow({ where: { id } })).status).toBe("declined");
}

it.each(failures)("B: %s conserva el beneficio automático y deshace solo la sustitución temporal", async path => {
  const c = await fixture(1500);
  const diner = await redeem(await issue(c.email));
  await db.dinerDiscount.create({ data: { dinerId: diner.id, percent: 10, active: true } });
  const bill = await order();
  const where = { id: bill.id };
  const original = {
    discountBillingCustomerId: c.id, discountBps: 1500, discountPct: 15,
    discountCents: bill.discountCents, totalCents: bill.totalCents, checkoutDiscountKey: null,
  };
  await failedCharge(bill, path);
  expect(await db.order.findUnique({ where })).toMatchObject(original);
  const temporary = await fixture(2225);
  const replacement = await staff(bill.id, temporary.id);
  expect(replacement.discountBps).toBe(2225);
  await db.billingCustomer.update({ where: { id: c.id }, data: { discountBps: 750 } });
  await failedCharge(replacement, path);
  expect(await db.order.findUnique({ where })).toMatchObject(original);
  const audit = await db.auditEvent.findMany({ where: { targetId: bill.id, kind: "order.customer_discount_reverted" } });
  expect(audit).toHaveLength(1);
  expect(audit[0].diff).toMatchObject({ discountPct: 22.25 });
  const own = await order();
  expect(own.discountPct).toBe(10);
  await failedCharge(await staff(own.id, temporary.id), path);
  expect(await db.order.findUnique({ where: { id: own.id } })).toMatchObject({
    discountPct: 10, discountBps: null, discountBillingCustomerId: null,
    discountCents: own.discountCents, totalCents: own.totalCents,
  });
});

it("B: salir de una pantalla antigua no deshace la selección de otra caja", async () => {
  const bill = await order();
  const first = await staff(bill.id, (await fixture(1250)).id);
  const second = await staff(bill.id, (await fixture(2000)).id);
  expect(await leaveCheckout(bill.id, first.checkoutDiscountKey)).toBe(false);
  expect(await leaveCheckout(bill.id, second.checkoutDiscountKey)).toBe(true);
  expect((await db.order.findUniqueOrThrow({ where: { id: bill.id } })).discountCents).toBe(0);
});

it("C: otra ronda solo alerta del descuento temporal, no del automático", async () => {
  const c = await fixture();
  await redeem(await issue(c.email));
  const bill = await order();
  await order(bill.id);
  expect((await loadOrderReview(db, bill.id))?.flags ?? []).not.toContain("stale_customer_discount");
  await staff(bill.id, (await fixture(2000)).id);
  await order(bill.id);
  expect((await loadOrderReview(db, bill.id))?.flags).toContain("stale_customer_discount");
});

it("E: una cortesía inicial guarda el 12,5 % aunque también haya un 10 % propio", async () => {
  const c = await fixture();
  const diner = await redeem(await issue(c.email));
  await db.dinerDiscount.create({ data: { dinerId: diner.id, percent: 10, active: true } });
  const item = await db.menuItem.findUniqueOrThrow({ where: { id: items[0].menuItemId } });
  const free = await db.menuItem.create({ data: { restaurantId: scope.restaurantId, categoryId: item.categoryId,
    name: "Cortesía", priceCents: 0 } });
  const first = await order(undefined, [{ menuItemId: free.id, qty: 1 }]);
  expect(first).toMatchObject({ discountCents: 0, discountBps: 1250, discountBillingCustomerId: c.id });
  const next = await order(first.id, [items[0]]);
  expect(next).toMatchObject({ discountBps: 1250, discountCents: Math.round(item.priceCents / 8) });
});

it("desidentificar conserva impuesto y propina y respeta pagos vivos", async () => {
  await redeem(await issue((await fixture()).email));
  const bill = await order();
  const where = { id: bill.id };
  const forgetDiner = () => forget(req("identify", {}, "DELETE"), { params: Promise.resolve(where) });
  await db.order.update({ where, data: { taxCents: 9500, tipCents: 2000 } });
  const payment = await db.payment.create({ data: { orderId: bill.id, method: "cash", amountCents: 100, status: "pending" } });
  scope.staff = true;
  expect((await forgetDiner()).status).toBe(409);
  expect((await db.order.findUniqueOrThrow({ where })).discountBps).toBe(1250);
  await db.payment.update({ where: { id: payment.id }, data: { status: "declined" } });
  expect((await forgetDiner()).status).toBe(200);
  expect(await db.order.findUnique({ where })).toMatchObject({
    dinerId: null, discountCents: 0, discountBps: null, totalCents: bill.subtotalCents + 11500,
  });
});

it("A: al trasladar un plato el resto conserva 12,5 % y el destino nuevo no lo hereda", async () => {
  await redeem(await issue((await fixture()).email));
  const bill = await order();
  const target = await db.table.create({ data: { restaurantId: scope.restaurantId, number: 7, qrToken: randomUUID() } });
  const lines = await db.orderItem.findMany({ where: { orderId: bill.id }, orderBy: { priceCentsSnapshot: "asc" } });
  const moved = await db.$transaction(tx => moveItemsToTableInTx(tx, {
    restaurantId: scope.restaurantId, role: "operator", userId: "test", placedBy: null,
    itemIds: [lines[0].id], sourceOrderId: bill.id, targetTableId: target.id, fallbackLocale: "es",
  }));
  if (moveItemsFailed(moved)) throw new Error("move");
  expect(await db.order.findUnique({ where: { id: bill.id } })).toMatchObject({
    discountBps: 1250, discountCents: Math.round(123457 / 8),
  });
  expect(await db.order.findUnique({ where: { id: moved.destOrderId } })).toMatchObject({ discountBps: null, discountCents: 0 });
});

it("F: pickup con sesión verificada conserva el precio completo", async () => {
  await redeem(await issue((await fixture(2000)).email));
  const table = await db.table.create({ data: { restaurantId: scope.restaurantId, number: -1, kind: "pickup", qrToken: randomUUID() } });
  const response = await pickup(req("pickup", {
    tableId: table.id, items: [items[0]], pickupName: "Cliente", pickupPhone: "3001234567", method: "demo_card",
  }), params);
  expect(response.status).toBe(200);
  const bill = await db.order.findUniqueOrThrow({ where: { id: (await response.json()).orderId } });
  expect(bill).toMatchObject({ orderType: "pickup", discountBps: null, discountCents: 0, totalCents: bill.subtotalCents });
});

it("F: ni pedir ni identificarse acepta descuentos o vínculos del cuerpo", async () => {
  const c = await fixture(5000);
  await manual(c);
  const forged = { dinerId: "otro", billingCustomerId: c.id, discountBps: 5000, discountPct: 50, discountCents: 99999 };
  const response = await newOrder(req("orders", { tableId, items, ...forged }), params);
  expect(response.status).toBe(200);
  const { orderId } = await response.json();
  expect(await db.order.findUnique({ where: { id: orderId } })).toMatchObject({ discountCents: 0, discountBps: null });
  const identified = await identify(req("identify", forged), { params: Promise.resolve({ slug, orderId }) });
  expect(identified.status).toBe(200);
  expect(await identified.json()).toMatchObject({ discountCents: 0, discountPct: null });
});
