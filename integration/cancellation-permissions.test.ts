import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { KitchenState, Prisma, Role } from "@prisma/client";
import { db } from "../src/lib/db";
import { consumeOrderStock, sweepUnconsumedOrders } from "../src/lib/erp/consumption";
import { commercialCancellations } from "../src/lib/orders/commercialCancellations";
import { loadOrdersList } from "../src/lib/orders/ordersListQuery";
import { parseServiceReportFilters } from "../src/lib/reports/serviceAdjustments";
import { getServiceReport } from "../src/lib/reports/serviceAdjustmentsQuery";
import { businessPeriodRange, parseOrdersView } from "../src/lib/orders/ordersView";
import { listOpenOrders } from "../src/lib/shift";
import { lockOrder } from "../src/lib/orderLock";
import { autoFireRoundInTx } from "../src/lib/kds/autoFire";

const h = vi.hoisted(() => ({ restaurantId: "", staffId: "", role: "mesero" as Role,
  audit: vi.fn(), event: vi.fn(), print: vi.fn(), access: true }));
vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: h.staffId, role: h.role, email: "staff@example.test" } }) }));
vi.mock("@/lib/activeRestaurant", () => ({
  getActiveRestaurantId: async () => h.restaurantId,
  getActiveContext: async () => ({ restaurantId: h.restaurantId, session: { user: { id: h.staffId, role: h.role, email: "staff@example.test" } } }),
}));
vi.mock("next-intl/server", () => ({ getLocale: async () => "es", getTranslations: async () => () => "Released empty table" }));
vi.mock("@/lib/rateLimit", () => ({ rateLimit: async () => true }));
vi.mock("@/lib/guestAccess", () => ({ canAccessOrder: async () => h.access, canAccessTable: async () => h.access }));
vi.mock("@/lib/events", () => ({ publishOrderEvent: h.event }));
vi.mock("@/lib/push", () => ({ sendPushToMeserosForTable: async () => {} }));
vi.mock("@/lib/auditLog", () => ({ recordAuditEvent: h.audit }));
vi.mock("@/lib/print/enqueue", () => ({ notifyAcceptedRoundTicketSafe: h.print }));
vi.mock("@/lib/kds/autoFireTickets", async (original) => ({ ...await original<typeof import("@/lib/kds/autoFireTickets")>(), notifyAutoFiredTickets: async () => {} }));
vi.mock("@/lib/prepaidRounds", () => ({ activateOpenRounds: async () => [] }));
vi.mock("@/lib/invoiceOnPaid", () => ({ issueInvoiceOnPaid: async () => ({ status: "skipped" }) }));
vi.mock("@/lib/meseroShift", () => ({ meseroNeedsShiftToCharge: async () => false }));
vi.mock("@/lib/waiterCommissionsSeal", () => ({ sealOrderCommission: async () => {} }));

import { PATCH as itemPatch } from "../src/app/api/operator/order-items/[id]/route";
import { PATCH as roundPatch } from "../src/app/api/operator/rounds/[id]/route";
import { PATCH as orderPatch } from "../src/app/api/operator/orders/[id]/route";
import { DELETE as dinerDelete } from "../src/app/api/tenant/[slug]/order-items/[id]/route";
import { POST as compPost } from "../src/app/api/tenant/[slug]/orders/[orderId]/comp/route";
import { POST as movePost } from "../src/app/api/operator/order-items/[id]/move/route";
import { POST as moveBatch } from "../src/app/api/operator/order-items/move/route";
import { POST as addCharge } from "../src/app/api/operator/order-items/route";
import { POST as openTicket, DELETE as discardTicket } from "../src/app/api/operator/pos/tickets/route";
import { POST as moveOrderPost } from "../src/app/api/operator/orders/[id]/move/route";

const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(url.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(url.pathname)) {
  throw new Error("Cancellation integration tests require a local mesapay_*test or mesapay_*validation database");
}
const slug = `cancellation-${randomUUID()}`;
let tenantId: string, tableId: string, manualTableId: string, menuItemId: string;
const request = (path: string, body: unknown, method = "PATCH") => new Request(`http://localhost${path}`, {
  method, headers: { host: "localhost", "content-type": "application/json" },
  ...(method === "DELETE" ? {} : { body: JSON.stringify(body) }),
});
const patchItem = (id: string, body: unknown) => itemPatch(request(`/api/operator/order-items/${id}`, body), { params: Promise.resolve({ id }) });
const patchRound = (id: string, body: unknown) => roundPatch(request(`/api/operator/rounds/${id}`, body), { params: Promise.resolve({ id }) });
const patchOrder = (id: string, status: string) => orderPatch(request(`/api/operator/orders/${id}`, { status }), { params: Promise.resolve({ id }) });
const deleteItem = (id: string) => dinerDelete(request(`/api/tenant/${slug}/order-items/${id}`, null, "DELETE"), { params: Promise.resolve({ slug, id }) });
const compOrder = (orderId: string) => compPost(request(`/api/tenant/${slug}/orders/${orderId}/comp`, { note: "Isolated test courtesy" }, "POST"), { params: Promise.resolve({ slug, orderId }) });
const moveItem = (id: string, targetTableId: string) => movePost(request(`/api/operator/order-items/${id}/move`, { targetTableId }, "POST"), { params: Promise.resolve({ id }) });
const moveOrder = (id: string, targetTableId: string) => moveOrderPost(request(`/api/operator/orders/${id}/move`, { targetTableId }, "POST"), { params: Promise.resolve({ id }) });
const cancel = { cancel: { reason: "Isolated test cancellation", markUnavailable: true } };
const comp = { cancel: { reason: "Isolated test complaint", kind: "comp" } };
async function fixture(states: KitchenState[] = ["placed"], options: { manual?: boolean; free?: boolean; served?: boolean } = {}) {
  const order = await db.order.create({ data: {
    restaurantId: tenantId, tableId: options.manual ? manualTableId : tableId,
    shortCode: randomUUID(), status: "placed", subtotalCents: states.length * 10000, totalCents: states.length * 10000,
    rounds: { create: { seq: 1, status: "placed" } },
  }, include: { rounds: true } });
  const round = order.rounds[0];
  const items = [];
  for (const kitchenStatus of states) items.push(await db.orderItem.create({ data: {
    orderId: order.id, roundId: round.id, menuItemId: options.free ? null : menuItemId,
    nameSnapshot: "Test dish", qty: 1, priceCentsSnapshot: 10000, kitchenStatus,
    servedAt: options.served ? new Date() : null,
  } }));
  return { order, round, items };
}
beforeAll(async () => {
  tenantId = (await db.restaurant.create({ data: { slug, name: "Cancellation test", compEnabled: true, compAllowedRoles: ["operator", "mesero"] } })).id;
  h.staffId = (await db.user.create({ data: { restaurantId: tenantId, email: `${slug}@example.test`, passwordHash: "unused-fixture", role: "mesero" } })).id;
  tableId = (await db.table.create({ data: { restaurantId: tenantId, number: 1, qrToken: randomUUID() } })).id;
  manualTableId = (await db.table.create({ data: { restaurantId: tenantId, number: -100, kind: "manual", qrToken: randomUUID() } })).id;
  const category = await db.category.create({ data: { restaurantId: tenantId, slug: "test", label: "Test" } });
  menuItemId = (await db.menuItem.create({ data: { restaurantId: tenantId, categoryId: category.id, name: "Test dish", priceCents: 10000 } })).id;
});
beforeEach(async () => {
  vi.clearAllMocks(); h.restaurantId = tenantId; h.role = "mesero"; h.access = true;
  await db.menuItem.update({ where: { id: menuItemId }, data: { available: true } });
});
afterAll(async () => {
  if (tenantId) await db.restaurant.delete({ where: { id: tenantId } });
  if (tenantId) await db.platformEvent.deleteMany({ where: { restaurantId: tenantId } });
  await db.$disconnect();
});

describe("prepared dish cancellation permissions on PostgreSQL", () => {
  it("el Resumen y Órdenes cuentan la cuenta y la ronda anuladas, y conservan todos los cierres en el historial", async () => {
    h.role = "operator";
    const audit = await vi.importActual<typeof import("../src/lib/auditLog")>("../src/lib/auditLog");
    h.audit.mockImplementationOnce(audit.recordAuditEvent);
    const whole = await fixture(["placed", "placed"]);
    expect((await patchOrder(whole.order.id, "cancelled")).status).toBe(200);
    const released = await fixture();
    expect((await patchItem(released.items[0].id, cancel)).status).toBe(200);
    expect((await patchOrder(released.order.id, "release_empty")).status).toBe(200);
    const gifted = await fixture();
    expect((await patchItem(gifted.items[0].id, comp)).status).toBe(200);
    expect((await patchOrder(gifted.order.id, "release_empty")).status).toBe(200);

    // Se traslada el último plato después de haber anulado otro en esa mesa.
    const moved = await fixture(["placed", "placed"]);
    expect((await patchItem(moved.items[0].id, cancel)).status).toBe(200);
    const dest = await db.table.create({ data: { restaurantId: tenantId, number: 511, qrToken: randomUUID() } });
    h.audit.mockImplementationOnce(audit.recordAuditEvent);
    expect((await moveItem(moved.items[1].id, dest.id)).status).toBe(200);
    const round = await fixture(["placed", "placed"]);
    expect((await patchRound(round.round.id, { status: "cancelled", reason: "Falta ingrediente" })).status).toBe(200);

    const day = "2026-11-09";
    const view = parseOrdersView({}, day);
    const createdAt = businessPeriodRange(view.period, 0);
    const ids = [whole, released, gifted, moved, round].map(f => f.order.id);
    await db.order.updateMany({ where: { id: { in: ids } }, data: { createdAt: new Date(day + "T12:00:00Z") } });
    expect(await db.order.count({ where: { restaurantId: tenantId, status: "cancelled", createdAt } })).toBe(5);
    const expected = [whole, released, moved, round].map(f => f.order.id).sort();
    expect((await commercialCancellations(tenantId, { createdAt })).map(o => o.id).sort()).toEqual(expected);
    const all = await loadOrdersList(tenantId, view, 0);
    expect(all.counts).toEqual({ all: 5, open: 0, paid: 0, cancelled: 4 });
    expect(all.summary).toEqual({ count: 5, paidCount: 0, paidSum: 0 });
    expect(all.rows.map(o => o.id).sort()).toEqual(ids.sort());
    const filtered = await loadOrdersList(tenantId, { ...view, status: "cancelled" }, 0);
    expect(filtered.summary.count).toBe(4);
    expect(filtered.rows.map(o => o.id).sort()).toEqual(expected);
    expect(await db.orderItem.count({ where: { orderId: { in: ids }, cancelledAt: { not: null } } })).toBe(5);
    expect(await db.orderItem.count({ where: { roundId: round.round.id, cancelledAt: null } })).toBe(2);
    const report = await getServiceReport(tenantId, parseServiceReportFilters("uncollected", { range: "all" }, 0));
    const adjustments = report.rows.filter(row => ids.includes(row.orderId));
    expect(adjustments.filter(row => row.kind === "item_comp")).toHaveLength(1);
    expect(adjustments.filter(row => row.kind === "round_cancel")).toHaveLength(2);
    expect(adjustments.reduce((sum, row) => sum + (row.amountCents ?? 0), 0)).toBe(70000);

    // El formato histórico del traslado no borra un plato anulado, en ningún orden temporal.
    const historical = { before: { orderId: moved.order.id }, after: { orderId: (await db.orderItem.findUniqueOrThrow({ where: { id: moved.items[1].id } })).orderId } };
    const adjustedAt = (await db.orderItem.findUniqueOrThrow({ where: { id: moved.items[0].id } })).cancelledAt!;
    const moveAudit = await db.auditEvent.findFirstOrThrow({ where: { restaurantId: tenantId, kind: "order_item.move", targetId: moved.items[1].id } });
    expect(moveAudit.diff).toMatchObject({ after: { sourceEmptied: true } });
    await db.auditEvent.update({ where: { id: moveAudit.id }, data: { diff: historical, occurredAt: new Date(adjustedAt.getTime() + 1000) } });
    expect(await commercialCancellations(tenantId, { id: moved.order.id })).toHaveLength(1);
    await db.auditEvent.update({ where: { id: moveAudit.id }, data: { occurredAt: new Date(adjustedAt.getTime() - 1000) } });
    expect(await commercialCancellations(tenantId, { id: moved.order.id })).toHaveLength(1);
  });

  it("trasladar solo platos vivos, individualmente o en lote, cierra sin anulación", async () => {
    h.role = "operator";
    const dest = await db.table.create({ data: { restaurantId: tenantId, number: 513, qrToken: randomUUID() } });
    const single = await fixture();
    const batch = await fixture(["placed", "placed"]);
    expect((await moveItem(single.items[0].id, dest.id)).status).toBe(200);
    expect((await moveBatch(request("/api/operator/order-items/move", {
      itemIds: batch.items.map(i => i.id), targetTableId: dest.id,
    }, "POST"))).status).toBe(200);
    const ids = [single.order.id, batch.order.id];
    expect(await db.order.count({ where: { id: { in: ids }, status: "cancelled" } })).toBe(2);
    expect(await commercialCancellations(tenantId, { id: { in: ids } })).toEqual([]);
  });

  it("una ronda histórica anulada conserva su evidencia aunque falte la fecha y el plato haya salido del menú", async () => {
    h.role = "operator";
    const f = await fixture();
    expect((await patchRound(f.round.id, { status: "cancelled", reason: "Agotado" })).status).toBe(200);
    await db.round.update({ where: { id: f.round.id }, data: { cancelledAt: null } });
    await db.orderItem.update({ where: { id: f.items[0].id }, data: { menuItemId: null } });
    await db.auditEvent.create({ data: {
      restaurantId: tenantId, actorEmail: "", actorRole: "operator", kind: "order_item.move",
      targetType: "order_item", targetId: "plato-trasladado", summary: "Traslado histórico",
      diff: { before: { orderId: f.order.id }, after: { orderId: "destino" } },
    } });
    expect(await commercialCancellations(tenantId, { id: f.order.id })).toHaveLength(1);
  });

  it("comp sin bitácora no acredita anulación aunque la ronda esté cancelada", async () => {
    const f = await fixture();
    await db.order.update({ where: { id: f.order.id }, data: { status: "cancelled" } });
    await db.round.update({ where: { id: f.round.id }, data: { status: "cancelled" } });
    await db.orderItem.update({ where: { id: f.items[0].id }, data: { cancellationKind: "comp", cancelledAt: new Date() } });
    expect(await commercialCancellations(tenantId, { id: f.order.id })).toEqual([]);
  });

  it("un cargo libre anulado y una cuenta de salón que nunca tuvo platos cierran sin venta", async () => {
    h.role = "operator";
    const free = await fixture([]);
    const charge = await addCharge(request("/api/operator/order-items", {
      orderId: free.order.id, name: "Servicio", qty: 1, unitPriceCents: 1000, taxKind: "none", taxPct: 0,
    }, "POST"));
    expect(charge.status).toBe(200);
    expect((await patchOrder(free.order.id, "cancelled")).status).toBe(200);
    const empty = await fixture([]);
    expect((await patchOrder(empty.order.id, "cancelled")).status).toBe(200);
    expect(await commercialCancellations(tenantId, { id: { in: [free.order.id, empty.order.id] } })).toEqual([]);
  });

  it.each(["cancelar cuenta", "borrar por QR"])("un cargo libre trasladado conserva su origen al %s", async action => {
    h.role = "operator";
    const f = await fixture([]);
    const target = await db.table.create({ data: {
      restaurantId: tenantId, number: action === "borrar por QR" ? 515 : 514, qrToken: randomUUID(),
    } });
    const charge = await addCharge(request("/api/operator/order-items", {
      orderId: f.order.id, name: "Cargo", qty: 1, unitPriceCents: 10000, taxKind: "included", taxPct: 0,
    }, "POST"));
    expect(charge.status).toBe(200);
    const { itemId } = await charge.json();
    expect((await moveItem(itemId, target.id)).status).toBe(200);
    const moved = await db.orderItem.findUniqueOrThrow({ where: { id: itemId } });
    expect(moved.roundId).not.toBeNull();
    const closed = action === "borrar por QR" ? await deleteItem(itemId) : await patchOrder(moved.orderId, "cancelled");
    expect(closed.status).toBe(200);
    expect(await commercialCancellations(tenantId, { id: moved.orderId })).toEqual([]);
  });

  it("descartar y recoger tiquetes POS vacíos no incrementa el contador", async () => {
    h.role = "operator";
    await db.restaurant.update({ where: { id: tenantId }, data: { posEnabled: true } });
    const path = "/api/operator/pos/tickets";
    const open = async () => {
      const res = await openTicket(request(path, {}, "POST"));
      expect(res.status).toBe(201);
      return (await res.json()).orderId as string;
    };
    const discarded = await open();
    const res = await discardTicket(new Request("http://localhost" + path, { method: "DELETE", body: JSON.stringify({ orderId: discarded }) }));
    expect(res.status).toBe(200);
    const stale = await open();
    await db.order.update({ where: { id: stale }, data: { createdAt: new Date(0), updatedAt: new Date(0) } });
    await open();
    const ids = [discarded, stale];
    expect(await db.order.count({ where: { id: { in: ids }, status: "cancelled" } })).toBe(2);
    expect(await commercialCancellations(tenantId, { id: { in: ids } })).toEqual([]);
  });

  it("cortesía de cuenta normal o facturada: sólo cuenta una anulación de plato independiente en la cancelada", async () => {
    h.role = "operator";
    const paid = await fixture();
    expect((await compOrder(paid.order.id)).status).toBe(200);
    expect((await db.order.findUniqueOrThrow({ where: { id: paid.order.id } })).status).toBe("paid");
    expect(await commercialCancellations(tenantId, { id: paid.order.id })).toEqual([]);
    const series = await db.creditNoteSeries.create({ data: { issuerNit: randomUUID(), environment: "2", prefix: "NC" } });
    for (const hadCancellation of [false, true]) {
      const f = await fixture(["placed", "placed"]);
      if (hadCancellation) expect((await patchItem(f.items[0].id, cancel)).status).toBe(200);
      const total = hadCancellation ? 10000 : 20000;
      const number = hadCancellation ? 2 : 1;
      const invoice = await db.simpleInvoice.create({ data: { restaurantId: tenantId, orderId: f.order.id,
        invoiceNumber: number, totalCents: total, snapshot: {} } });
      const note = await db.creditNote.create({ data: { restaurantId: tenantId, originalInvoiceId: invoice.id,
        seriesId: series.id, number, documentNumber: "NC" + number, fiscalKey: randomUUID(), requestId: randomUUID(),
        requestHash: "fixture", reasonCode: "2", reasonText: "Anulación", snapshot: {}, subtotalCents: total,
        taxCents: 0, totalCents: total, dianDocument: { create: { restaurantId: tenantId, kind: "credit_note", state: "accepted" } } } });
      try {
        expect((await compOrder(f.order.id)).status).toBe(200);
        expect(await db.order.findUniqueOrThrow({ where: { id: f.order.id } })).toMatchObject({ status: "cancelled", compedAt: expect.any(Date) });
        expect(await commercialCancellations(tenantId, { id: f.order.id })).toHaveLength(hadCancellation ? 1 : 0);
      } finally {
        await db.dianDocument.deleteMany({ where: { creditNoteId: note.id } });
        await db.creditNote.delete({ where: { id: note.id } });
      }
    }
    await db.creditNoteSeries.delete({ where: { id: series.id } });
  });

  it("un traslado no puede cerrar la cuenta sin guardar su causa", async () => {
    h.role = "operator";
    const f = await fixture();
    const target = await db.table.create({ data: { restaurantId: tenantId, number: 512, qrToken: randomUUID() } });
    h.audit.mockRejectedValueOnce(new Error("audit write failed"));
    expect((await moveItem(f.items[0].id, target.id)).status).toBe(500);
    expect(await db.orderItem.findUniqueOrThrow({ where: { id: f.items[0].id } })).toMatchObject({ orderId: f.order.id });
    expect(await db.order.findUniqueOrThrow({ where: { id: f.order.id } })).toMatchObject({ status: "placed", totalCents: 10000 });
    expect(await db.order.count({ where: { tableId: target.id } })).toBe(0);
  });

  it.each([
    ["operator", 200], ["platform_admin", 200], ["group_admin", 200], ["mesero", 200],
    ["kitchen", 403], ["bar", 403], ["terminal", 403],
  ] as const)("release_empty as %s returns %i", async (role, status) => {
    const { order } = await fixture([]);
    h.role = role;
    expect((await patchOrder(order.id, "release_empty")).status).toBe(status);
    const current = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(current.status).toBe(status === 200 ? "cancelled" : "placed");
  });

  it("logs an unexpected inventory status and still releases the table", async () => {
    const { order } = await fixture([]);
    await db.order.update({ where: { id: order.id }, data: { stockConsumedAt: new Date() } });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await patchOrder(order.id, "release_empty")).status).toBe(200);
      expect(log).toHaveBeenCalledWith("release_empty_stock_unexpected", {
        orderId: order.id, restaurantId: tenantId, status: "already",
      });
    } finally {
      log.mockRestore();
    }
  });

  it.each(["served comp", "in_kitchen cancel", "ready cancel", "multiple", "round"] as const)(
    "releases an empty table after %s without recording a sale", async (scenario) => {
      h.role = "operator";
      const served = scenario === "served comp";
      const states: KitchenState[] = scenario === "multiple" ? ["placed", "ready"] :
        [served || scenario === "ready cancel" ? "ready" : scenario === "round" ? "placed" : "in_kitchen"];
      const f = await fixture(states, { served });
      if (served) await db.order.update({ where: { id: f.order.id }, data: { status: "served", servedAt: new Date() } });
      if (scenario === "round") {
        expect((await patchRound(f.round.id, { status: "cancelled", reason: "Test" })).status).toBe(200);
        expect((await db.order.findUniqueOrThrow({ where: { id: f.order.id } })).status).toBe("cancelled");
        expect((await listOpenOrders(tenantId, f.order.createdAt)).some(o => o.id === f.order.id)).toBe(false);
        return;
      } else {
        for (const item of f.items) expect((await patchItem(item.id, served ? comp : cancel)).status).toBe(200);
      }
      const openOrders = () => listOpenOrders(tenantId, f.order.createdAt);
      expect((await openOrders()).find(o => o.id === f.order.id)).toMatchObject({ totalCents: 0, canRelease: true });
      expect((await db.round.findUniqueOrThrow({ where: { id: f.round.id } })).status).toBe("cancelled");
      h.role = "mesero";
      expect((await patchOrder(f.order.id, "release_empty")).status).toBe(200);
      expect((await openOrders()).some(o => o.id === f.order.id)).toBe(false);
      expect(await db.order.findUniqueOrThrow({ where: { id: f.order.id } })).toMatchObject({status:"cancelled", paidAt:null, compedAt:null});
      expect(await db.payment.count({where:{orderId:f.order.id}})).toBe(0);
      expect(await db.simpleInvoice.count({where:{orderId:f.order.id}})).toBe(0);
      expect(await db.auditEvent.count({where:{targetId:f.order.id,kind:"order.cancel",actorUserId:h.staffId}})).toBe(1);
    });
  it("rechecks live dishes and approved or pending money before release", async () => {
    for (const blocker of ["dish", "pending", "approved", "amount"] as const) {
      const f = await fixture(blocker === "dish" ? ["placed"] : []);
      if (blocker === "pending" || blocker === "approved") await db.payment.create({
        data:{orderId:f.order.id,method:"cash",status:blocker,amountCents:100,tipCents:100},
      });
      if (blocker === "amount") await db.order.update({where:{id:f.order.id},data:{totalCents:100}});
      expect((await patchOrder(f.order.id, "release_empty")).status).toBe(409);
      expect((await listOpenOrders(tenantId, f.order.createdAt)).find(o=>o.id===f.order.id)).toMatchObject({canRelease:false});
    }
  });
  it("consumes explicit comps once on release, on payment and via the paid sweep", async () => {
    h.role = "operator";
    await db.restaurant.update({ where: { id: tenantId }, data: { enabledModules: ["inventory", "recipes"] } });
    const ingredient = await db.ingredient.create({ data: { restaurantId: tenantId, name: "Arroz", measureKind: "mass",
      stockLevel: { create: { restaurantId: tenantId, qtyBase: 1000, totalValueCents: 10000 } } } });
    const recipe = await db.recipe.create({ data: { restaurantId: tenantId, menuItemId,
      items: { create: { ingredientId: ingredient.id, qtyBase: 20 } } } });
    try {
      for (const path of ["release", "paid", "sweep"]) {
        const f = await fixture(["ready", "placed"]);
        expect((await patchItem(f.items[0].id, comp)).status).toBe(200);
        expect((await patchItem(f.items[1].id, cancel)).status).toBe(200);
        if (path === "release") {
          expect((await patchOrder(f.order.id, "release_empty")).status).toBe(200);
        } else {
          await db.orderItem.create({ data: { orderId: f.order.id, menuItemId, qty: 1, nameSnapshot: "Plato adicional", priceCentsSnapshot: 10000 } });
          await db.order.update({ where: { id: f.order.id }, data: { status: "paid", paidAt: new Date(), subtotalCents:10000, totalCents:10000 } });
          if (path === "paid") expect(await consumeOrderStock(f.order.id)).toMatchObject({status:"consumed"});
        }
        await sweepUnconsumedOrders();
        await consumeOrderStock(f.order.id);
        expect((await db.order.findUniqueOrThrow({ where: { id: f.order.id } })).stockConsumedAt).toBeInstanceOf(Date);
        const movements = await db.stockMovement.findMany({where:{orderId:f.order.id}});
        expect(movements).toHaveLength(1);
        expect(Math.abs(movements[0].qtyBase)).toBe(path === "release" ? 20 : 40);
      }
    } finally {
      await db.recipe.delete({where:{id:recipe.id}});
    }
  });
  it("backfills legacy preparation evidence, excluding technical manual/free lines and untouched siblings", async () => {
    const started = await fixture();
    const legacy = await fixture(["ready"], { served: true });
    const manual = await fixture(["ready"], { served: true, manual: true });
    const free = await fixture(["ready"], { served: true, free: true });
    const mixed = await fixture(["ready", "placed"]);
    const unrounded = await fixture(["ready"]);
    await db.orderItem.update({ where: { id: unrounded.items[0].id }, data: { roundId: null } });
    const timestamp = new Date("2026-10-01T12:00:00Z");
    await db.round.update({ where: { id: started.round.id }, data: { kitchenStartedAt: timestamp } });
    const sql = readFileSync(new URL("../prisma/migrations/20261002200000_preparation_cancellation_control/migration.sql", import.meta.url), "utf8").split(/;\s*/).slice(1).join(";");
    // Run only the backfill inside a rolled-back transaction, preserving
    // the rest of the isolated database used by other regression suites.
    await expect(db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(sql);
      const item = (id: string) => tx.orderItem.findUniqueOrThrow({ where: { id } });
      expect((await item(started.items[0].id)).preparationFirstStartedAt).toEqual(timestamp);
      expect((await item(legacy.items[0].id)).preparationFirstStartedAt).toEqual(legacy.items[0].servedAt);
      expect((await item(manual.items[0].id)).preparationFirstStartedAt).toBeNull();
      expect((await item(free.items[0].id)).preparationFirstStartedAt).toBeNull();
      expect((await item(mixed.items[0].id)).preparationFirstStartedAt).not.toBeNull();
      expect((await item(mixed.items[1].id)).preparationFirstStartedAt).toBeNull();
      expect((await item(unrounded.items[0].id)).preparationFirstStartedAt).not.toBeNull();
      throw new Error("ROLLBACK_BACKFILL_FIXTURE");
    })).rejects.toThrow("ROLLBACK_BACKFILL_FIXTURE");
  });
  it.each(["mesero", "kitchen", "bar"] as Role[])("%s can reject a never-started item but cannot cancel prepared or ready food", async (role) => {
    h.role = role;
    for (const state of ["in_kitchen", "ready"] as KitchenState[]) {
      const f = await fixture([state]);
      const before = await db.order.findUniqueOrThrow({ where: { id: f.order.id } });
      const res = await patchItem(f.items[0].id, cancel);
      expect(res.status).toBe(403);
      expect((await res.json()).error).toBe("cancellation_admin_required");
      expect((await db.orderItem.findUniqueOrThrow({ where: { id: f.items[0].id } })).cancelledAt).toBeNull();
      expect(await db.order.findUniqueOrThrow({ where: { id: f.order.id } })).toEqual(before);
      expect((await db.menuItem.findUniqueOrThrow({ where: { id: menuItemId } })).available).toBe(true);
    }
    expect(h.audit).not.toHaveBeenCalled(); expect(h.event).not.toHaveBeenCalled(); expect(h.print).not.toHaveBeenCalled();
    const pending = await fixture();
    expect((await patchItem(pending.items[0].id, cancel)).status).toBe(200);
    expect((await db.order.findUniqueOrThrow({ where: { id: pending.order.id } })).totalCents).toBe(0);
  });
  it.each(["operator", "platform_admin", "group_admin"] as Role[])("%s can cancel cooked food and comp served food with audit", async (role) => {
    h.role = role;
    const cooking = await fixture(["in_kitchen"]);
    expect((await patchItem(cooking.items[0].id, cancel)).status).toBe(200);
    const served = await fixture(["ready"], { served: true });
    expect((await patchItem(served.items[0].id, cancel)).status).toBe(409);
    expect((await patchItem(served.items[0].id, comp)).status).toBe(200);
    expect(await db.orderItem.findUniqueOrThrow({ where: { id: served.items[0].id } })).toMatchObject({ cancellationKind: "comp", cancelledByEmail: "staff@example.test" });
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ kind: "order_item.comp" }));
  });
  it("waiter courtesy configuration cannot override served-item or whole-bill restrictions", async () => {
    const f = await fixture(["ready"], { served: true });
    for (const res of [await patchItem(f.items[0].id, comp), await compOrder(f.order.id)]) {
      expect(res.status).toBe(403); expect((await res.json()).error).toBe("cancellation_admin_required");
    }
    expect((await db.order.findUniqueOrThrow({ where: { id: f.order.id } })).totalCents).toBe(10000);
    expect(h.audit).not.toHaveBeenCalled();
  });
  it("allows configured waiter courtesy for never-prepared food and group-admin courtesy for served food", async () => {
    const pending = await fixture();
    expect((await compOrder(pending.order.id)).status).toBe(200);
    h.role = "group_admin";
    const ready = await fixture(["ready"], { served: true });
    expect((await compOrder(ready.order.id)).status).toBe(200);
  });
  it("blocks mixed-round and whole-order cancellation as soon as any dish starts", async () => {
    const f = await fixture(["placed", "in_kitchen"]);
    for (const res of [await patchRound(f.round.id, { status: "cancelled", reason: "Test reason" }), await patchOrder(f.order.id, "cancelled")]) {
      expect(res.status).toBe(403); expect((await res.json()).error).toBe("cancellation_admin_required");
    }
    expect((await db.round.findUniqueOrThrow({ where: { id: f.round.id } })).status).toBe("placed");
    expect(await db.orderItem.count({ where: { orderId: f.order.id, cancelledAt: null } })).toBe(2);
    h.role = "operator";
    expect((await patchOrder(f.order.id, "cancelled")).status).toBe(409);
  });
  it("preserves normal never-started round and whole-order cancellation", async () => {
    const a = await fixture();
    expect((await patchRound(a.round.id, { status: "cancelled", reason: "Test reason" })).status).toBe(200);
    const b = await fixture();
    expect((await patchOrder(b.order.id, "cancelled")).status).toBe(200);
    expect((await db.orderItem.findUniqueOrThrow({ where: { id: b.items[0].id } })).cancellationKind).toBe("cancel");
  });
  it("item status reset and undo serving do not restore waiter or diner cancellation", async () => {
    const f = await fixture(["ready"], { served: true });
    expect((await patchItem(f.items[0].id, { served: false })).status).toBe(200);
    expect((await patchItem(f.items[0].id, { kitchenStatus: "placed" })).status).toBe(200);
    const reset = await db.orderItem.findUniqueOrThrow({ where: { id: f.items[0].id } });
    expect(reset.preparationFirstStartedAt).toEqual(f.items[0].servedAt);
    expect(reset.preparationStartedAt).toBeNull(); expect(reset.servedAt).toBeNull(); expect(reset.kitchenStatus).toBe("placed");
    expect((await patchItem(reset.id, cancel)).status).toBe(403);
    expect((await deleteItem(reset.id)).status).toBe(409);
    expect((await patchRound(f.round.id, { status: "cancelled", reason: "Test reason" })).status).toBe(403);
    expect((await compOrder(f.order.id)).status).toBe(403);
  });
  it("bulk and automatic preparation stamp each item, even if its timer is later reset", async () => {
    for (const automatic of [false, true]) {
      const f = await fixture(["placed", "placed"]);
      if (automatic) await db.$transaction(async (tx) => {
        await lockOrder(tx, f.order.id);
        await autoFireRoundInTx(tx, { roundId: f.round.id, flags: { kitchenAutoFire: true, barAutoFire: true }, now: new Date() });
      });
      else expect((await patchRound(f.round.id, { status: "in_kitchen" })).status).toBe(200);
      expect(await db.orderItem.count({ where: { orderId: f.order.id, preparationFirstStartedAt: { not: null } } })).toBe(2);
      expect((await patchRound(f.round.id, { status: "placed" })).status).toBe(200);
      expect((await patchItem(f.items[0].id, cancel)).status).toBe(403);
      expect((await patchOrder(f.order.id, "cancelled")).status).toBe(403);
    }
  });
  it("legacy whole-order delivery cannot bypass the preparation guard", async () => {
    const f = await fixture();
    expect((await patchOrder(f.order.id, "served")).status).toBe(200);
    expect((await patchItem(f.items[0].id, cancel)).status).toBe(403);
  });
  it("moving a reset prepared dish preserves its restriction and both totals", async () => {
    const f = await fixture();
    expect((await patchItem(f.items[0].id, { kitchenStatus: "in_kitchen" })).status).toBe(200);
    expect((await patchItem(f.items[0].id, { kitchenStatus: "placed" })).status).toBe(200);
    const first = (await db.orderItem.findUniqueOrThrow({ where: { id: f.items[0].id } })).preparationFirstStartedAt;
    const target = await db.table.create({ data: { restaurantId: tenantId, number: 500, qrToken: randomUUID() } });
    expect((await moveItem(f.items[0].id, target.id)).status).toBe(200);
    const moved = await db.orderItem.findUniqueOrThrow({ where: { id: f.items[0].id } });
    expect(moved.orderId).not.toBe(f.order.id);
    expect(moved.preparationFirstStartedAt).toEqual(first);
    expect(moved.kitchenStatus).toBe("placed");
    expect((await patchItem(moved.id, cancel)).status).toBe(403);
    expect((await deleteItem(moved.id)).status).toBe(409);
    expect((await patchOrder(moved.orderId, "cancelled")).status).toBe(403);
    expect(await db.order.findUniqueOrThrow({ where: { id: f.order.id } })).toMatchObject({ status: "cancelled", totalCents: 0 });
    expect((await db.order.findUniqueOrThrow({ where: { id: moved.orderId } })).totalCents).toBe(10000);
  });
  it("concurrent move cannot escape the cooking/cancellation order lock", async () => {
    const f = await fixture();
    const target = await db.table.create({ data: { restaurantId: tenantId, number: 501, qrToken: randomUUID() } });
    let unlock!: () => void, hasLock!: () => void;
    const locked = new Promise<void>((resolve) => { hasLock = resolve; });
    const gate = new Promise<void>((resolve) => { unlock = resolve; });
    const cook = db.$transaction(async (tx) => {
      await lockOrder(tx, f.order.id); hasLock(); await gate;
      await autoFireRoundInTx(tx, { roundId: f.round.id, flags: { kitchenAutoFire: true, barAutoFire: false }, now: new Date() });
    }, { timeout: 10000 });
    await locked;
    const moving = moveItem(f.items[0].id, target.id);
    const cancelling = patchItem(f.items[0].id, cancel);
    let waiting = 0;
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        const rows = await db.$queryRaw<{ count: bigint }[]>`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FOR UPDATE%'`;
        waiting = Number(rows[0].count);
        if (waiting >= 2) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally { unlock(); }
    await cook;
    const [moveResponse, cancelResponse] = await Promise.all([moving, cancelling]);
    expect(waiting).toBeGreaterThanOrEqual(2);
    expect(moveResponse.status).toBe(200);
    expect([403, 409]).toContain(cancelResponse.status);
    const item = await db.orderItem.findUniqueOrThrow({ where: { id: f.items[0].id } });
    expect(item.cancelledAt).toBeNull(); expect(item.preparationFirstStartedAt).not.toBeNull();
    expect((await patchItem(item.id, cancel)).status).toBe(403);
  });
  it("manual invoice and free-charge technical served flags remain cancellable", async () => {
    for (const options of [{ manual: true }, { free: true }]) {
      const f = await fixture(["ready"], { ...options, served: true });
      expect((await patchItem(f.items[0].id, cancel)).status).toBe(200);
    }
    const manual = await fixture(["ready"], { manual: true, served: true });
    expect((await patchOrder(manual.order.id, "cancelled")).status).toBe(200);
  });
  it("diner can delete untouched food, but cannot delete cancelled-round food or pending payments", async () => {
    const untouched = await fixture(); expect((await deleteItem(untouched.items[0].id)).status).toBe(200);
    expect(await db.orderItem.count({ where: { orderId: untouched.order.id } })).toBe(0);
    expect((await commercialCancellations(tenantId, { id: untouched.order.id })).map(o => o.id)).toEqual([untouched.order.id]);
    const marker = await db.auditEvent.findFirstOrThrow({ where: { restaurantId: tenantId, targetId: untouched.order.id, kind: "order.cancel" } });
    const foreign = await db.restaurant.create({ data: { name: "Otro", slug: randomUUID() } });
    try {
      expect(await commercialCancellations(foreign.id, { id: untouched.order.id })).toEqual([]);
      await db.auditEvent.update({ where: { id: marker.id }, data: { restaurantId: foreign.id } });
      expect(await commercialCancellations(tenantId, { id: untouched.order.id })).toEqual([]);
      await db.auditEvent.update({ where: { id: marker.id }, data: { restaurantId: tenantId, occurredAt: new Date(0) } });
      expect(await commercialCancellations(tenantId, { id: untouched.order.id })).toEqual([]);
    } finally {
      await db.restaurant.delete({ where: { id: foreign.id } });
    }
    expect(marker.summary).toBe("El comensal canceló su último plato: Test dish");
    const cancelled = await fixture();
    await db.round.update({ where: { id: cancelled.round.id }, data: { status: "cancelled" } });
    expect((await deleteItem(cancelled.items[0].id)).status).toBe(409);
    const reserved = await fixture();
    await db.payment.create({ data: { orderId: reserved.order.id, amountCents: 10000, method: "kushki_card", status: "pending" } });
    for (const res of [await deleteItem(reserved.items[0].id), await patchOrder(reserved.order.id, "cancelled")]) expect(res.status).toBe(409);
    expect(await db.orderItem.count({ where: { orderId: reserved.order.id, cancelledAt: null } })).toBe(1);
  });
  it("closed bills and restaurant boundaries remain enforced", async () => {
    const f = await fixture();
    h.restaurantId = "other-restaurant";
    expect((await patchItem(f.items[0].id, cancel)).status).toBe(403);
    expect((await patchRound(f.round.id, { status: "cancelled", reason: "Test reason" })).status).toBe(403);
    expect((await patchOrder(f.order.id, "cancelled")).status).toBe(403);
    h.restaurantId = tenantId; h.access = false;
    expect((await deleteItem(f.items[0].id)).status).toBe(403);
    h.access = true;
    for (const status of ["paying", "paid", "cancelled"] as const) {
      await db.order.update({ where: { id: f.order.id }, data: { status } });
      expect((await patchItem(f.items[0].id, cancel)).status).toBe(409);
    }
  });
  it("rereads after waiting for kitchen under the order lock (stale item, round and order requests)", async () => {
    for (const path of ["item", "round", "order", "diner", "comp"] as const) {
      const f = await fixture();
      let unlock!: () => void, hasLock!: () => void;
      const locked = new Promise<void>((resolve) => { hasLock = resolve; });
      const gate = new Promise<void>((resolve) => { unlock = resolve; });
      const cook = db.$transaction(async (tx: Prisma.TransactionClient) => {
        await lockOrder(tx, f.order.id); hasLock(); await gate;
        await autoFireRoundInTx(tx, { roundId: f.round.id, flags: { kitchenAutoFire: true, barAutoFire: false }, now: new Date() });
      }, { timeout: 10000 });
      await locked;
      const pending = path === "item" ? patchItem(f.items[0].id, cancel) : path === "round"
        ? patchRound(f.round.id, { status: "cancelled", reason: "Test reason" }) : path === "order"
          ? patchOrder(f.order.id, "cancelled") : path === "diner" ? deleteItem(f.items[0].id) : compOrder(f.order.id);
      // Verify the request really reached a blocked row lock before allowing
      // preparation to commit; a fixed sleep alone would not prove the race.
      let waiting = false;
      try {
        for (let attempt = 0; attempt < 100; attempt++) {
          const rows = await db.$queryRaw<{ count: bigint }[]>`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FOR UPDATE%'`;
          if (Number(rows[0].count) > 0) { waiting = true; break; }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      } finally { unlock(); }
      await cook;
      const response = await pending;
      expect(waiting).toBe(true);
      expect(response.status).toBe(path === "diner" ? 409 : 403);
      expect((await db.orderItem.findUniqueOrThrow({ where: { id: f.items[0].id } })).cancelledAt).toBeNull();
      expect((await db.order.findUniqueOrThrow({ where: { id: f.order.id } })).totalCents).toBe(10000);
    }
  });
  it.each(["item", "whole order"] as const)("rejects %s transfer after the locked source moves outside the waiter's section", async (path) => {
    const f = await fixture();
    const baseNumber = path === "item" ? 701 : 703;
    const destination = await db.table.create({ data: { restaurantId: tenantId, number: baseNumber, qrToken: randomUUID() } });
    const displaced = await db.table.create({ data: { restaurantId: tenantId, number: baseNumber + 1, qrToken: randomUUID() } });
    await db.user.update({ where: { id: h.staffId }, data: { assignedTableNumbers: [1, destination.number] } });
    const itemBefore = await db.orderItem.findUniqueOrThrow({ where: { id: f.items[0].id } });
    const roundBefore = await db.round.findUniqueOrThrow({ where: { id: f.round.id } });
    let unlock!: () => void, hasLock!: () => void;
    let blockerPid = 0;
    const locked = new Promise<void>((resolve) => { hasLock = resolve; });
    const gate = new Promise<void>((resolve) => { unlock = resolve; });
    const relocating = db.$transaction(async (tx) => {
      const [connection] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      blockerPid = connection.pid;
      await lockOrder(tx, f.order.id);
      hasLock();
      await gate;
      // Simulate an administrator's committed relocation after the waiter
      // read the old source. Only this relocation is allowed to persist.
      return tx.order.update({ where: { id: f.order.id }, data: { tableId: displaced.id } });
    }, { timeout: 10000 });
    await locked;
    const pending = path === "item" ? moveItem(f.items[0].id, destination.id) : moveOrder(f.order.id, destination.id);
    let waiting = false;
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        const rows = await db.$queryRaw<{ waiting: boolean }[]>`
          SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND query LIKE '%FOR UPDATE%'
              AND ${blockerPid} = ANY(pg_blocking_pids(pid))
          ) AS waiting`;
        if (rows[0].waiting) { waiting = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally { unlock(); }
    try {
      const relocatedOrder = await relocating;
      const response = await pending;
      expect(waiting).toBe(true);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: "source_out_of_scope" });
      expect(await db.order.findUniqueOrThrow({ where: { id: f.order.id } })).toEqual(relocatedOrder);
      expect(await db.orderItem.findUniqueOrThrow({ where: { id: f.items[0].id } })).toEqual(itemBefore);
      expect(await db.round.findUniqueOrThrow({ where: { id: f.round.id } })).toEqual(roundBefore);
      expect(await db.order.count({ where: { tableId: destination.id } })).toBe(0);
      expect(h.audit).not.toHaveBeenCalled();
      expect(h.event).not.toHaveBeenCalled();
      expect(h.print).not.toHaveBeenCalled();
    } finally {
      await db.user.update({ where: { id: h.staffId }, data: { assignedTableNumbers: [] } });
    }
  });

});
