import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OrderItem, Prisma, Role, TableKind } from "@prisma/client";
import { db } from "@/lib/db";
import { liveOrderTotals } from "@/lib/orderTotals";
import { MOVE_ITEMS_MAX } from "@/lib/moveOrderItem";
import { POST as single } from "@/app/api/operator/order-items/[id]/move/route";
import { POST as batch } from "@/app/api/operator/order-items/move/route";

const h = vi.hoisted(() => ({ tenant: "", user: "", role: "operator" as Role, event: vi.fn(), audit: vi.fn() }));
vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: h.user, role: h.role, email: "operator@example.test" } }) }));
vi.mock("@/lib/activeRestaurant", () => ({
  getActiveContext: async () => ({ restaurantId: h.tenant, session: { user: { id: h.user, role: h.role } } }),
}));
vi.mock("next-intl/server", () => ({ getLocale: async () => "es" }));
vi.mock("@/lib/rateLimit", () => ({ rateLimit: async () => true }));
vi.mock("@/lib/events", () => ({ publishOrderEvent: h.event }));
vi.mock("@/lib/auditLog", () => ({ recordAuditEvent: h.audit }));

const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(url.hostname) || !/^\/mesapay_.*_test$/.test(url.pathname)) {
  throw new Error("Select an isolated local PostgreSQL test database");
}
let otherTenant: string, menuItemId: string, tableNumber = 0;
const newTenant = () => db.restaurant.create({ data: { name: "Move test", slug: randomUUID(), salesTaxKind: "inc", salesTaxPct: 8 } });
const table = (restaurantId = h.tenant, kind: TableKind = "standard") => db.table.create({
  data: { restaurantId, kind, number: ++tableNumber, qrToken: randomUUID() },
});
const customer = () => db.diner.create({ data: { restaurantId: h.tenant, email: randomUUID()+"@example.test", passwordHash: "unused" } });
const req = (path: string, body: unknown) => new Request("http://localhost/api/operator/order-items/"+path, {
  method: "POST", headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify(body),
});
const moveOne = (id: string, targetTableId: string) => single(req(id+"/move", { targetTableId }), { params: Promise.resolve({ id }) });
const moveMany = (itemIds: string[], targetTableId: string, sourceOrderId?: string) => batch(req("move", { itemIds, targetTableId, sourceOrderId }));
async function rejected(response: Response, status: number, error: string) {
  expect({ status: response.status, body: await response.json() }).toMatchObject({ status, body: { error } });
}

async function bill(discountPct: number | null = null, tipCents = 0, restaurantId = h.tenant) {
  const location = await table(restaurantId);
  const dinerId = discountPct ? (await customer()).id : null;
  const order = await db.order.create({ data: {
    restaurantId, tableId: location.id, status: "placed", shortCode: randomUUID(), discountPct, dinerId, tipCents,
  } });
  const round = await db.round.create({ data: { orderId: order.id, seq: 1, status: "placed", placedByName: "Original" } });
  return { order, round, location };
}
type Bill = Awaited<ReturnType<typeof bill>>;
async function dish(b: Bill, name: string, price: number, overrides: Partial<Pick<OrderItem,
  "qty" | "roundId" | "menuItemId" | "kitchenStatus" | "taxPct" | "taxKind" | "cancelledAt" | "cancellationKind">> = {}) {
  return db.orderItem.create({ data: { orderId: b.order.id, roundId: b.round.id, menuItemId,
    nameSnapshot: name, priceCentsSnapshot: price, qty: 1, modifierSelections: [{ label: "Extra", priceCents: 7 }],
    notes: "Sin sal", ...overrides } });
}
const lines = (id: string) => db.orderItem.findMany({ where: { orderId: id }, orderBy: { nameSnapshot: "asc" } });
const readOrder = (id: string) => db.order.findUniqueOrThrow({ where: { id } });
const money = { subtotalCents: true, taxCents: true, discountCents: true, discountPct: true, tipCents: true, totalCents: true } as const;

beforeAll(async () => {
  h.tenant = (await newTenant()).id;
  otherTenant = (await newTenant()).id;
  h.user = (await db.user.create({ data: { restaurantId: h.tenant, role: "mesero", email: randomUUID()+"@example.test", passwordHash: "unused" } })).id;
  const cat = await db.category.create({ data: { restaurantId: h.tenant, slug: "menu", label: "Menu" } });
  menuItemId = (await db.menuItem.create({ data: { restaurantId: h.tenant, categoryId: cat.id, name: "Menu", priceCents: 100 } })).id;
});
beforeEach(() => { vi.clearAllMocks(); h.role = "operator"; });
afterAll(async () => {
  await db.restaurant.deleteMany({ where: { id: { in: [h.tenant, otherTenant] } } });
  await db.$disconnect();
});

describe("batch and sequential single moves on the current implementation", () => {
  it.each([
    [null, null], [17, null], [null, 9], [17, 9],
  ] as const)("batch and both sequential permutations agree to the cent (source %s, target %s)", async (srcPct, dstPct) => {
    async function scenario(mode: "batch" | "forward" | "reverse") {
      const src = await bill(srcPct, 31), dst = await bill(dstPct, 47);
      // Snapshot unit prices already include modifier prices. Null taxKind embeds the tenant tax.
      const a = await dish(src, "A", 1307, { qty: 3 });
      const b = await dish(src, "B", 983, { taxKind: "iva", taxPct: 19 });
      const stays = await dish(src, "C", 753, { taxKind: "inc", taxPct: 8 });
      const existing = await dish(dst, "D", 299, { qty: 2 });
      for (const bill of [src, dst]) {
        await db.order.update({ where: { id: bill.order.id }, data: liveOrderTotals(await lines(bill.order.id), bill.order) });
      }
      const beforeGross = (await readOrder(src.order.id)).subtotalCents + (await readOrder(dst.order.id)).subtotalCents;
      if (mode === "batch") {
        expect((await moveMany([a.id, b.id], dst.location.id)).status).toBe(200);
      } else {
        for (const item of mode === "forward" ? [a, b] : [b, a]) expect((await moveOne(item.id, dst.location.id)).status).toBe(200);
      }
      const sourceLines = await lines(src.order.id), targetLines = await lines(dst.order.id);
      expect(sourceLines).toEqual([stays]);
      expect(targetLines).toHaveLength(3);
      for (const [i, original] of [a, b, existing].entries()) {
        expect(targetLines[i]).toEqual({ ...original, orderId: dst.order.id, roundId: i < 2 ? expect.any(String) : existing.roundId });
      }
      for (const bill of [src, dst]) {
        expect(await readOrder(bill.order.id)).toMatchObject({
          ...liveOrderTotals(await lines(bill.order.id), bill.order), dinerId: bill.order.dinerId,
          discountPct: bill.order.discountPct, tipCents: bill.order.tipCents,
        });
      }
      const amounts = await Promise.all([src, dst].map(bill => db.order.findUniqueOrThrow({ where: { id: bill.order.id }, select: money })));
      expect(amounts[0].subtotalCents + amounts[1].subtotalCents).toBe(beforeGross);
      return amounts;
    }
    const expected = await scenario("batch");
    expect(await scenario("forward")).toEqual(expected);
    expect(await scenario("reverse")).toEqual(expected);
  });

  it("creates the same anonymous destination for a batch and successive single moves", async () => {
    const results = [];
    for (const mode of ["batch", "forward", "reverse"]) {
      const src = await bill(13, 17), target = await table();
      const a = await dish(src, "A", 129, { qty: 3 }), b = await dish(src, "B", 751);
      await dish(src, "Service", 511, { menuItemId: null, roundId: null, taxKind: "iva", taxPct: 19 });
      if (mode === "batch") expect((await moveMany([a.id, b.id], target.id)).status).toBe(200);
      else for (const item of mode === "forward" ? [a, b] : [b, a]) {
        expect((await moveOne(item.id, target.id)).status).toBe(200);
      }
      const dest = await db.order.findFirstOrThrow({ where: { tableId: target.id } });
      expect(dest).toMatchObject({ dinerId: null, discountBillingCustomerId: null, discountPct: null });
      // The unmoved, taxable service is still an open bill.
      expect(await readOrder(src.order.id)).toMatchObject({ status: "placed", ...liveOrderTotals(await lines(src.order.id), src.order) });
      results.push(await Promise.all([src.order.id, dest.id].map(id =>
        db.order.findUniqueOrThrow({ where: { id }, select: money }))));
    }
    expect(results[1]).toEqual(results[0]);
    expect(results[2]).toEqual(results[0]);
  });

  it.each(["approved", "pending"] as const)("blocks %s payments on either side, including moving the last dish", async status => {
    for (const side of ["source", "target"]) {
      const src = await bill(), dst = await bill();
      const a = await dish(src, "A", 7000), b = await dish(src, "B", 3000);
      await db.order.update({ where: { id: src.order.id }, data: { subtotalCents: 10000, totalCents: 10000 } });
      const existing = await dish(dst, "Destination", 10000);
      await db.order.update({ where: { id: dst.order.id }, data: { subtotalCents: 10000, totalCents: 10000 } });
      const orderId = side === "source" ? src.order.id : dst.order.id;
      const payment = await db.payment.create({ data: { orderId, method: "cash", status, amountCents: 6000 } });
      await rejected(await moveOne(a.id, dst.location.id), 409, "operation_conflict");
      await rejected(await moveMany([a.id, b.id], dst.location.id), 409, "operation_conflict");
      expect(await lines(src.order.id)).toEqual([a, b]);
      await db.orderItem.update({ where: { id: b.id }, data: { cancelledAt: new Date() } });
      await rejected(await moveOne(a.id, dst.location.id), 409, "operation_conflict");
      expect(await db.payment.findUnique({ where: { id: payment.id } })).toEqual(payment);
      expect((await readOrder(src.order.id)).status).toBe("placed");
      expect(await lines(dst.order.id)).toEqual([existing]);
    }
  });
});

it("groups by original round and state, keeps the kitchen trace and closes the empty source", async () => {
  const src = await bill(15), dst = await table();
  const second = await db.round.create({ data: { orderId: src.order.id, seq: 2, placedByName: "Second", status: "ready" } });
  const original = await Promise.all([
    dish(src, "A", 101), dish(src, "B", 303), dish(src, "C", 505, { kitchenStatus: "ready" }),
    dish(src, "D", 707, { kitchenStatus: "ready", roundId: second.id }),
  ]);
  expect((await moveMany(original.map(it => it.id), dst.id)).status).toBe(200);
  const dest = await db.order.findFirstOrThrow({ where: { tableId: dst.id } });
  expect(dest).toMatchObject({ dinerId: null, discountPct: null, discountCents: 0, discountBillingCustomerId: null });
  const moved = await lines(dest.id);
  expect(moved).toHaveLength(4);
  moved.forEach((it, i) => expect(it).toEqual({ ...original[i], orderId: dest.id, roundId: expect.any(String) }));
  expect(moved[0].roundId).toBe(moved[1].roundId);
  const rounds = await db.round.findMany({ where: { orderId: dest.id }, orderBy: { seq: "asc" } });
  expect(rounds.map(r => [r.status, r.placedByName, r.placedAt])).toEqual([
    ["placed", "Original", src.round.placedAt], ["ready", "Original", src.round.placedAt], ["ready", "Second", second.placedAt],
  ]);
  expect(await db.round.count({ where: { orderId: src.order.id } })).toBe(0);
  expect(await readOrder(src.order.id)).toMatchObject({ status: "cancelled", totalCents: 0 });
  expect(h.event.mock.calls).toEqual([src.order.id, dest.id].map(orderId => [h.tenant, { type: "order.updated", orderId }]));
  expect(h.audit).toHaveBeenCalledTimes(1);
  expect(await db.printJob.count({ where: { restaurantId: h.tenant } })).toBe(0);
});

it.each(["operator", "platform_admin", "group_admin", "mesero", "kitchen", "bar", "terminal"] as const)("enforces the role gate for %s", async role => {
  h.role = role;
  const src = await bill(), dst = await table();
  const item = await dish(src, "A", 200);
  const allowed = ["operator", "platform_admin", "group_admin", "mesero"].includes(role);
  expect((await moveMany([item.id], dst.id)).status).toBe(allowed ? 200 : 403);
  expect((await lines(src.order.id)).length).toBe(allowed ? 0 : 1);
});

it("accepts a full batch at the shared limit as one round", async () => {
  const src = await bill(), target = await table();
  const ids = Array.from({ length: MOVE_ITEMS_MAX }, () => randomUUID());
  await db.orderItem.createMany({ data: ids.map(id => ({
    id, orderId: src.order.id, roundId: src.round.id, menuItemId, nameSnapshot: "Dish", qty: 1, priceCentsSnapshot: 1,
  })) });
  expect((await moveMany(ids, target.id)).status).toBe(200);
  const dest = await db.order.findFirstOrThrow({ where: { tableId: target.id }, include: { rounds: true } });
  expect(dest.subtotalCents).toBe(ids.length);
  expect(dest.rounds).toHaveLength(1);
  expect((await lines(dest.id)).map(item => item.id).sort()).toEqual(ids.sort());
});

it("validates policy and both waiter assignments", async () => {
  h.role = "mesero";
  const src = await bill(), dst = await table(), item = await dish(src, "A", 300);
  const move = () => moveMany([item.id], dst.id);
  await db.restaurant.update({ where: { id: h.tenant }, data: { adminOnlyTableMove: true } });
  try { await rejected(await move(), 403, "table_move_admin_only"); }
  finally { await db.restaurant.update({ where: { id: h.tenant }, data: { adminOnlyTableMove: false } }); }
  try {
    for (const [number, error] of [[src.location.number, "target_out_of_scope"], [dst.number, "source_out_of_scope"]] as const) {
      await db.user.update({ where: { id: h.user }, data: { assignedTableNumbers: [number] } });
      await rejected(await move(), 403, error);
    }
  } finally { await db.user.update({ where: { id: h.user }, data: { assignedTableNumbers: [] } }); }
});

it("rejects stale and excluded lines atomically and names each affected dish", async () => {
  const src = await bill(), dst = await table(), third = await table();
  const a = await dish(src, "A", 300), b = await dish(src, "B", 400);
  const cancelled = await dish(src, "Comp", 500, { cancelledAt: new Date(), cancellationKind: "comp" });
  const cancelledRound = await db.round.create({ data: { orderId: src.order.id, seq: 2, status: "cancelled" } });
  const old = await dish(src, "Old", 800, { roundId: cancelledRound.id });
  const incompatible = [cancelled, old];
  const res = await moveMany([a.id, ...incompatible.map(i => i.id)], dst.id);
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ error: "item_cancelled", items: incompatible.map(i => ({ id: i.id, name: i.nameSnapshot })) });
  expect((await moveOne(b.id, third.id)).status).toBe(200);
  const stale = await moveMany([a.id, b.id], dst.id, src.order.id);
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ error: "items_moved", items: [{ id: b.id, name: "B" }] });
  expect(await db.orderItem.findUnique({ where: { id: a.id } })).toEqual(a);
  expect(await db.order.count({ where: { tableId: dst.id } })).toBe(0);
});

it.each([
  { menu: false, round: false }, { menu: false, round: true }, { menu: true, round: false },
])("preserves the single-route contract from main for lines excluded from a batch (menu=$menu, round=$round)", async ({ menu, round }) => {
  const src = await bill(), target = await table();
  const kept = await dish(src, "Meal", 997);
  const charge = await dish(src, "Service", 1111, {
    menuItemId: menu ? menuItemId : null, roundId: round ? src.round.id : null, qty: 2, taxKind: "iva", taxPct: 19,
  });
  const res = await moveMany([kept.id, charge.id], target.id);
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({ error: "items_not_movable", items: [{ id: charge.id, name: "Service" }] });
  expect(await lines(src.order.id)).toEqual([kept, charge]);
  expect(await db.order.count({ where: { tableId: target.id } })).toBe(0);

  const one = await moveOne(charge.id, target.id);
  expect(one.status).toBe(200);
  expect(await one.json()).toEqual({ ok: true, targetTableNumber: target.number });
  expect(await readOrder(src.order.id)).toMatchObject({ subtotalCents: 997, taxCents: 0, totalCents: 997, status: "placed" });
  const dest = await db.order.findFirstOrThrow({ where: { tableId: target.id }, include: { rounds: true, items: true } });
  expect(dest).toMatchObject({ subtotalCents: 2222, taxCents: 422, totalCents: 2644, rounds: [{ seq: 1, status: "placed" }] });
  expect(dest.items).toEqual([{ ...charge, orderId: dest.id, roundId: dest.rounds[0].id }]);
  expect(await lines(src.order.id)).toEqual([kept]);
});

it("withholds a moved dish name outside the waiter's section", async () => {
  const src = await bill(), dst = await table(), outside = await bill();
  const a = await dish(src, "A", 120), moved = await dish(outside, "Private dish", 330);
  await db.user.update({ where: { id: h.user }, data: { assignedTableNumbers: [src.location.number, dst.number] } });
  h.role = "mesero";
  try {
    const response = await moveMany([a.id, moved.id], dst.id, src.order.id);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "source_out_of_scope", items: [] });
  } finally {
    await db.user.update({ where: { id: h.user }, data: { assignedTableNumbers: [] } });
  }
});

it("rejects malformed selections and isolates source accounts and tenants", async () => {
  const src = await bill(), other = await bill(), foreign = await bill(null, 0, otherTenant), dst = await table();
  const a = await dish(src, "A", 70), b = await dish(other, "B", 30), c = await dish(foreign, "Private", 90, { menuItemId: null });
  for (const [ids, code] of [[[], "items_required"], [[a.id, a.id], "items_duplicate"],
    [Array(MOVE_ITEMS_MAX+1).fill(a.id), "items_too_many"], [[a.id, b.id], "items_mixed_orders"]] as const) {
    await rejected(await moveMany([...ids], dst.id), 400, code);
  }
  const hidden = await moveMany([a.id, c.id], dst.id, src.order.id);
  expect(hidden.status).toBe(404);
  expect(await hidden.json()).toEqual({ error: "not_found", items: [] });
  await rejected(await moveMany([a.id], foreign.location.id), 404, "not_found");
  expect(await lines(src.order.id)).toEqual([a]);
});

it("rejects same table, paying, closed, invoiced, POS and manual accounts", async () => {
  const src = await bill(), dst = await bill(), a = await dish(src, "A", 70);
  const move = () => moveMany([a.id], dst.location.id);
  await rejected(await moveMany([a.id], src.location.id), 400, "same_table");
  for (const kind of ["manual", "pos"] as const) {
    for (const loc of [src.location, dst.location]) {
      await db.table.update({ where: { id: loc.id }, data: { kind } });
      await rejected(await move(), 409, kind === "manual" ? "manual_invoice" : "pos_move_not_allowed");
      await db.table.update({ where: { id: loc.id }, data: { kind: "standard" } });
    }
  }
  for (const [bill, status, code] of [[dst, "paying", "target_order_paying"], [src, "paying", "order_paying"], [src, "paid", "order_closed"]] as const) {
    await db.order.update({ where: { id: bill.order.id }, data: { status } });
    await rejected(await move(), 409, code);
    await db.order.update({ where: { id: bill.order.id }, data: { status: "placed" } });
  }
  for (const bill of [dst, src]) {
    const invoice = await db.simpleInvoice.create({ data: { restaurantId: h.tenant, orderId: bill.order.id, invoiceNumber: ++tableNumber, snapshot: {}, totalCents: 70 } });
    await rejected(await move(), 409, "order_invoiced");
    await db.simpleInvoice.delete({ where: { id: invoice.id } });
  }
  expect(await lines(src.order.id)).toEqual([a]);
});

// Hold a row until this request is actually waiting for our PostgreSQL transaction.
async function moveAcrossConcurrentChange(
  lock: (tx: Prisma.TransactionClient) => Promise<unknown>,
  move: () => Promise<Response>,
  change: (tx: Prisma.TransactionClient) => Promise<unknown>,
) {
  let response!: Promise<Response>;
  await db.$transaction(async tx => {
    await lock(tx);
    response = move();
    await expect.poll(async () => {
      const [row] = await tx.$queryRaw<{ waiting: boolean }[]>`
        SELECT EXISTS (SELECT FROM pg_locks WHERE NOT granted AND locktype = 'transactionid'
          AND transactionid = pg_current_xact_id()::text::xid) AS waiting`;
      return row.waiting;
    }).toBe(true);
    await change(tx);
  }, { timeout: 10000 });
  return response;
}

it("rolls back the batch if a group writes fewer rows than selected", async () => {
  const src = await bill(), third = await bill(), target = await table();
  const a = await dish(src, "A", 100), b = await dish(src, "B", 200);
  const result = await moveAcrossConcurrentChange(
    tx => tx.$queryRaw`SELECT id FROM "OrderItem" WHERE id = ${b.id} FOR UPDATE`,
    () => moveMany([a.id, b.id], target.id, src.order.id),
    tx => tx.orderItem.update({ where: { id: b.id }, data: { orderId: third.order.id, roundId: third.round.id } }),
  );
  await rejected(result, 409, "operation_conflict");
  expect(await lines(src.order.id)).toEqual([a]);
  expect(await db.order.count({ where: { tableId: target.id } })).toBe(0);
  expect(h.audit).not.toHaveBeenCalled();
});

it("rejects a destination bill opened after choosing the accounts to lock", async () => {
  const src = await bill(), target = await table(), a = await dish(src, "A", 100);
  const result = await moveAcrossConcurrentChange(
    tx => tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${src.order.id} FOR UPDATE`,
    () => moveMany([a.id], target.id, src.order.id),
    tx => tx.order.create({ data: { restaurantId: h.tenant, tableId: target.id, status: "placed", shortCode: randomUUID() } }),
  );
  await rejected(result, 409, "operation_conflict");
  expect(await lines(src.order.id)).toEqual([a]);
  const dest = await db.order.findFirstOrThrow({ where: { tableId: target.id } });
  expect(await lines(dest.id)).toEqual([]);
});

it.each(["batch", "single"])("serializes an overlapping batch and %s without a partial move", async opponent => {
  const src = await bill(), left = await table(), right = await table();
  const a = await dish(src, "A", 120), b = await dish(src, "B", 330);
  // Hold the real move lock until both requests have captured the original source.
  let release!: () => void, acquired!: () => void;
  const held = new Promise<void>(resolve => { acquired = resolve; });
  const done = new Promise<void>(resolve => { release = resolve; });
  const barrier = db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"order-item-move:"+h.tenant}, 0))`;
    acquired();
    await done;
  }, { timeout: 12000 });
  await held;
  const calls = Promise.all([moveMany([a.id, b.id], left.id), opponent === "batch" ?
    moveMany([b.id, a.id], right.id) : moveOne(b.id, right.id)]);
  try {
    await expect.poll(async () => Number((await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory'`)[0].n)).toBe(2);
  } finally { release(); await barrier; }
  const results = await calls;
  expect(results.map(r => r.status).sort()).toEqual([200, 409]);
  const leftWon = results[0].ok;
  const moved = await db.orderItem.findMany({ where: { id: { in: [a.id, b.id] } }, include: { order: true }, orderBy: { nameSnapshot: "asc" } });
  expect(moved.map(i => i.order.tableId)).toEqual(leftWon ? [left.id, left.id] : [opponent === "batch" ? right.id : src.location.id, right.id]);
  expect(moved.map(i => i.priceCentsSnapshot)).toEqual([120, 330]);
  expect(h.audit).toHaveBeenCalledTimes(1);
});
