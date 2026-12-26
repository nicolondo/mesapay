import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

/**
 * Flujo de la restauración con la base mockeada: el orden exacto de lo que
 * pasa dentro de la transacción es lo que importa (lock → SET LOCAL
 * app.restoring → borrado → inserción → Restaurant), y eso no lo puede
 * verificar el test de integración desde afuera.
 */
const mocks = vi.hoisted(() => {
  const log: string[] = [];
  const raw = vi.fn<(...args: unknown[]) => Promise<unknown>>();
  const query = vi.fn<(...args: unknown[]) => Promise<unknown>>();
  const restaurantFind = vi.fn();
  const restaurantUpdate = vi.fn();
  const backupFind = vi.fn();
  const creditCount = vi.fn().mockResolvedValue(0);
  const supportDocCount = vi.fn().mockResolvedValue(0);
  const createBackup = vi.fn();
  const delegates = new Map<string, { deleteMany: ReturnType<typeof vi.fn>; createMany: ReturnType<typeof vi.fn>; findMany: ReturnType<typeof vi.fn> }>();
  const delegateFor = (name: string) => {
    let d = delegates.get(name);
    if (!d) {
      d = {
        deleteMany: vi.fn(async () => {
          log.push(`delete:${name}`);
          return { count: 0 };
        }),
        createMany: vi.fn(async (args: { data: unknown[] }) => {
          log.push(`insert:${name}:${args.data.length}`);
          return { count: args.data.length };
        }),
        findMany: vi.fn(async (): Promise<Record<string, unknown>[]> => []),
      };
      delegates.set(name, d);
    }
    return d;
  };
  const tx = new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop === "$executeRaw") return raw;
        if (prop === "$queryRaw") return query;
        if (prop === "creditNote") return { ...delegateFor(prop), count: creditCount };
        if (prop === "supportDocument") return { ...delegateFor(prop), count: supportDocCount };
        if (prop === "restaurant") return { findUniqueOrThrow: restaurantFind, update: restaurantUpdate };
        return delegateFor(prop);
      },
    },
  );
  const db = {

    creditNote: { count: creditCount },
    supportDocument: { count: supportDocCount },
    $transaction: vi.fn(async (run: (tx: unknown) => unknown) => run(tx)),
  };
  return { log, raw, query, restaurantFind, restaurantUpdate, backupFind, createBackup, delegates, delegateFor, db, creditCount, supportDocCount };
});
vi.mock("@/lib/db", () => ({ db: mocks.db }));
vi.mock("./reader", () => ({
  async readBackup() {
    const { restaurantId, data } = await mocks.backupFind();
    const tables: Record<string, unknown[]> = data.tables;
    return {
      ...data, restaurantId, lock: async () => {},
      lengths: Object.fromEntries(Object.entries(tables).map(([key, value]) => [key, value?.length ?? null])),
      ingredients: tables.Ingredient ?? [],
      barcodes: tables.IngredientBarcode ?? [],
      async *batches(_tx: unknown, name: string) {
        if (tables[name]?.length) yield tables[name];
      },
    };
  },
}));
vi.mock("./service", () => ({ createBackup: mocks.createBackup }));
import { BackupError } from "./errors";
import { restoreSnapshot } from "./restore";
import { backupModelNames, delegateName, topologicalOrder } from "./tables";

/** Tagged template (`strings, ...values`) o `Prisma.Sql` ya armado → Sql. */
const sqlOf = (call: unknown[]): Prisma.Sql =>
  typeof (call[0] as { sql?: unknown })?.sql === "string"
    ? (call[0] as Prisma.Sql)
    : Prisma.sql(call[0] as TemplateStringsArray, ...(call.slice(1) as Prisma.Sql[]));

function snapshot(overrides: Partial<Record<string, Record<string, unknown>[]>> = {}) {
  const tables: Record<string, Record<string, unknown>[]> = {};
  for (const name of backupModelNames()) tables[name] = [];
  return {
    version: 1,
    takenAt: "2026-09-18T04:00:00.000Z",
    restaurantId: "r1",
    restaurant: { id: "r1", slug: "fixture", name: "Fixture", tagline: "vieja", plan: "trial", invoiceNextNumber: 3 },
    tables: { ...tables, ...overrides },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.creditCount.mockResolvedValue(0);
  mocks.supportDocCount.mockResolvedValue(0);
  mocks.log.length = 0;
  mocks.raw.mockImplementation(async (...args: unknown[]) => {
    mocks.log.push(`raw:${sqlOf(args).sql.replace(/\s+/g, " ").trim().slice(0, 60)}`);
    return 0;
  });
  mocks.restaurantFind.mockResolvedValue({ invoiceNextNumber: 9 });
  mocks.restaurantUpdate.mockImplementation(async () => {
    mocks.log.push("update:Restaurant");
    return {};
  });
  mocks.createBackup.mockResolvedValue({ id: "pre-1" });
});

describe("restoreSnapshot", () => {
  it("never rewinds payouts or wallet tracking even when an old snapshot contains them", async () => {
    mocks.backupFind.mockResolvedValue({ restaurantId: "r1", data: snapshot({
      Payout: [{ id: "old-payout", restaurantId: "r1", status: "initialized" }],
      WalletTrackingAccount: [{ id: "old-cut", restaurantId: "r1" }],
      WalletTrackingEntry: [], WalletBalanceSnapshot: [],
    }) });
    await restoreSnapshot({ restaurantId: "r1", backupId: "old-backup" });
    for (const name of ["payout", "walletTrackingAccount", "walletTrackingEntry", "walletBalanceSnapshot"]) {
      expect(mocks.delegateFor(name).deleteMany).not.toHaveBeenCalled();
      expect(mocks.delegateFor(name).createMany).not.toHaveBeenCalled();
    }
  });
  it("rejects a backup of another restaurant before touching anything", async () => {
    mocks.backupFind.mockResolvedValue({ restaurantId: "other", data: snapshot() });
    await expect(restoreSnapshot({ restaurantId: "r1", backupId: "b1" })).rejects.toMatchObject({ code: "backup_not_found" });
    expect(mocks.createBackup).not.toHaveBeenCalled();
    expect(mocks.db.$transaction).not.toHaveBeenCalled();
  });
  it("refuses a partial snapshot, naming the missing tables, without a pre_restore copy", async () => {
    const data = snapshot();
    delete data.tables.Voucher;
    delete data.tables.OrderItem;
    mocks.backupFind.mockResolvedValue({ restaurantId: "r1", data });
    let error: unknown;
    await restoreSnapshot({ restaurantId: "r1", backupId: "b1" }).catch((e) => (error = e));
    expect(error).toBeInstanceOf(BackupError);
    expect((error as BackupError).details.missing?.sort()).toEqual(["OrderItem", "Voucher"]);
    expect(mocks.createBackup).not.toHaveBeenCalled();
    expect(mocks.db.$transaction).not.toHaveBeenCalled();
  });
  it("takes the pre_restore copy first and runs the transaction in the right order", async () => {
    mocks.backupFind.mockResolvedValue({
      restaurantId: "r1",
      data: snapshot({
        Table: [{ id: "t1", restaurantId: "r1", number: 1, qrToken: "q", createdAt: "2026-09-18T04:00:00.000Z" }],
        Order: [{ id: "o1", restaurantId: "r1", tableId: "t1", status: "cancelled", shortCode: "A", createdAt: "2026-09-18T04:00:00.000Z" }],
        Payment: [{ id: "p1", orderId: "o1", method: "demo_cash", status: "approved", amountCents: 1000, shiftId: null, collectedByUserId: null, createdAt: "2026-09-18T04:00:00.000Z" }],
      }),
    });
    const result = await restoreSnapshot({ restaurantId: "r1", backupId: "b1", actorId: "u1" });
    expect(mocks.createBackup).toHaveBeenCalledWith({ restaurantId: "r1", kind: "pre_restore", createdById: "u1" });
    expect(mocks.db.$transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 600000, maxWait: 30000 });
    expect(result).toEqual({ restored: expect.objectContaining({ Table: 1, Order: 1, Payment: 1, MenuItem: 0 }), pruned: {}, preRestoreBackupId: "pre-1" });

    const order = topologicalOrder();
    const log = mocks.log;
    // 1. lock, 2. GUC de bypass (local a la transacción), 3. borrado
    // hijos→padres, 4. inserción padres→hijos, 5. Restaurant. Nada después.
    expect(log[0]).toMatch(/^raw:SELECT pg_advisory_xact_lock/);
    expect(log[1]).toBe("raw:SET LOCAL app.restoring = '1'");
    expect(log[2]).toBe("raw:SET LOCAL app.ingredient_barcodes_restore = '1'");
    // El log registra el delegate (`orderItem`), el orden trae el modelo (`OrderItem`).
    expect(log[3]).toBe("delete:" + delegateName(order.delete[0]));
    const deletes = log.filter((l) => l.startsWith("delete:")).map((l) => l.slice(7));
    expect(deletes).toEqual(order.delete.map(delegateName));
    const inserts = log.filter((l) => l.startsWith("insert:")).map((l) => l.split(":")[1]);
    expect(inserts).toEqual(["table", "order", "payment"]); // sólo las tablas con filas
    expect(log.indexOf("delete:" + delegateName(order.delete.at(-1)!))).toBeLessThan(log.indexOf("insert:table:1"));
    expect(log.indexOf("insert:payment:1")).toBeLessThan(log.indexOf("update:Restaurant"));
    expect(log.at(-1)).toBe("update:Restaurant");
    // El GUC se pone UNA vez y con SET LOCAL: sin RESET al final (muere con la
    // transacción) y sin ALTER TABLE (nada de locks de tabla).
    expect(log.filter((l) => l.includes("app.restoring"))).toHaveLength(1);
    expect(log.some((l) => /ALTER TABLE|TRIGGER|RESET/.test(l))).toBe(false);
    expect(mocks.query).not.toHaveBeenCalled();
  });
  it("updates the restaurant row without identity, credentials or platform columns, and never lowers the invoice counter", async () => {
    mocks.backupFind.mockResolvedValue({
      restaurantId: "r1",
      data: snapshot(),
    });
    await restoreSnapshot({ restaurantId: "r1", backupId: "b1" });
    const patch = mocks.restaurantUpdate.mock.calls[0][0].data;
    expect(patch).toMatchObject({ name: "Fixture", tagline: "vieja", invoiceNextNumber: 9 });
    for (const skipped of ["id", "slug", "plan", "kushkiPrivateKeyEnc", "suspended", "enabledModules"]) {
      expect(patch).not.toHaveProperty(skipped);
    }
  });
  it("never lowers the expense counter (G-0001…): an old snapshot without it keeps the live one, a newer one raises it", async () => {
    mocks.restaurantFind.mockResolvedValue({ invoiceNextNumber: 9, expenseNextNumber: 41 });
    mocks.backupFind.mockResolvedValue({ restaurantId: "r1", data: snapshot() });
    await restoreSnapshot({ restaurantId: "r1", backupId: "b1" });
    expect(mocks.restaurantUpdate.mock.calls[0][0].data).toMatchObject({ expenseNextNumber: 41 });

    mocks.restaurantUpdate.mockClear();
    const newer = snapshot();
    (newer.restaurant as Record<string, unknown>).expenseNextNumber = 12;
    mocks.backupFind.mockResolvedValue({ restaurantId: "r1", data: newer });
    await restoreSnapshot({ restaurantId: "r1", backupId: "b1" });
    expect(mocks.restaurantUpdate.mock.calls[0][0].data).toMatchObject({ expenseNextNumber: 41 });

    mocks.restaurantUpdate.mockClear();
    mocks.restaurantFind.mockResolvedValue({ invoiceNextNumber: 9, expenseNextNumber: 5 });
    mocks.backupFind.mockResolvedValue({ restaurantId: "r1", data: newer });
    await restoreSnapshot({ restaurantId: "r1", backupId: "b1" });
    expect(mocks.restaurantUpdate.mock.calls[0][0].data).toMatchObject({ expenseNextNumber: 12 });
  });
  it.each([undefined, null])("derives an old shift's missing business date (%s) from the snapshot cutoff", async (businessDate) => {
    const original = snapshot({
      Shift: [{
        id: "shift-1", restaurantId: "r1", openedById: "u1",
        openedAt: "2026-10-18T06:18:00.000Z", openingCashCents: "1000",
        ...(businessDate === null ? { businessDate: null } : {}),
      }],
    });
    const data = { ...original, restaurant: { ...original.restaurant, businessDayCutoffHour: 5 } };
    mocks.delegateFor("user").findMany.mockResolvedValue([{ id: "u1" }]);
    mocks.restaurantFind.mockResolvedValue({ invoiceNextNumber: 9, businessDayCutoffHour: 0 });
    mocks.backupFind.mockResolvedValue({ restaurantId: "r1", data });

    await restoreSnapshot({ restaurantId: "r1", backupId: "b1" });

    expect(mocks.delegateFor("shift").createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({
        openedAt: new Date("2026-10-18T06:18:00Z"),
        businessDate: new Date("2026-10-17T00:00:00Z"),
      })],
      skipDuplicates: false,
    });
    expect(data.tables.Shift![0].businessDate).toBe(businessDate);
  });
  it("preserves a backed-up shift business date even when its snapshot cutoff differs", async () => {
    const original = snapshot({
      Shift: [{
        id: "shift-1", restaurantId: "r1", openedById: "u1",
        openedAt: "2026-10-18T06:18:00.000Z", openingCashCents: "1000",
        businessDate: "2026-10-17T00:00:00.000Z",
      }],
    });
    const data = { ...original, restaurant: { ...original.restaurant, businessDayCutoffHour: 0 } };
    mocks.delegateFor("user").findMany.mockResolvedValue([{ id: "u1" }]);
    mocks.backupFind.mockResolvedValue({ restaurantId: "r1", data });

    await restoreSnapshot({ restaurantId: "r1", backupId: "b1" });

    expect(mocks.delegateFor("shift").createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ businessDate: new Date("2026-10-17T00:00:00Z") })],
      skipDuplicates: false,
    });
  });
  it("does not touch the triggers themselves, only the transaction-local setting", async () => {
    mocks.backupFind.mockResolvedValue({ restaurantId: "r1", data: snapshot() });
    await restoreSnapshot({ restaurantId: "r1", backupId: "b1" });
    expect(mocks.log.filter((l) => l.startsWith("raw:"))).toEqual([
      expect.stringMatching(/^raw:SELECT pg_advisory_xact_lock/),
      "raw:SET LOCAL app.restoring = '1'",
      "raw:SET LOCAL app.ingredient_barcodes_restore = '1'",
    ]);
  });
});

describe("ingredient barcode restore compatibility", () => {
  const createdAt = "2026-09-18T04:00:00.000Z";
  const ingredient = (id: string, barcode: string | null, restaurantId = "r1") => ({
    id, restaurantId, name: id, measureKind: "count", barcode, createdAt,
  });
  const barcode = (id: string, ingredientId: string, code: string, restaurantId = "r1") => ({
    id, restaurantId, ingredientId, barcode: code, createdAt,
  });
  const restore = (data: ReturnType<typeof snapshot>) => {
    mocks.backupFind.mockResolvedValue({ restaurantId: "r1", data });
    return restoreSnapshot({ restaurantId: "r1", backupId: "barcodes" });
  };
  const inserted = () => mocks.delegateFor("ingredientBarcode").createMany.mock.calls[0]?.[0].data;

  it("derives principal codes from a legacy snapshot without mutating the stored copy", async () => {
    const data = snapshot({ Ingredient: [ingredient("i1", "00123ab"), ingredient("i2", null)] });
    delete data.tables.IngredientBarcode;

    const result = await restore(data);

    expect(result.restored.IngredientBarcode).toBe(1);
    expect(inserted()).toEqual([{
      id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
      restaurantId: "r1", ingredientId: "i1", barcode: "00123ab", createdAt: new Date(createdAt),
    }]);
    expect(data.tables).not.toHaveProperty("IngredientBarcode");
  });

  it("preserves every modern code and its original identifier, including primary-less products", async () => {
    const rows = [barcode("primary", "i1", "00123"), barcode("alias", "i1", "Code128ab"), barcode("only-alias", "i2", "9900")];
    const data = snapshot({ Ingredient: [ingredient("i1", "00123"), ingredient("i2", null)], IngredientBarcode: rows });

    const result = await restore(data);

    expect(result.restored.IngredientBarcode).toBe(3);
    expect(result.pruned).toEqual({});
    expect(inserted()).toEqual(rows.map((row) => ({ ...row, createdAt: new Date(createdAt) })));
    expect(data.tables.IngredientBarcode).toEqual(rows);
  });

  it("fills a missing primary record without discarding any valid additional codes", async () => {
    const alias = barcode("alias", "i1", "additional");
    const data = snapshot({ Ingredient: [ingredient("i1", "00123")], IngredientBarcode: [alias] });

    const result = await restore(data);

    expect(result.restored.IngredientBarcode).toBe(2);
    expect(inserted()).toEqual([
      { ...alias, createdAt: new Date(createdAt) },
      expect.objectContaining({ restaurantId: "r1", ingredientId: "i1", barcode: "00123" }),
    ]);
    expect(data.tables.IngredientBarcode).toEqual([alias]);
  });

  it("drops cross-tenant records and references to ingredients outside the snapshot", async () => {
    const own = barcode("own", "i1", "00123");
    const data = snapshot({
      Ingredient: [ingredient("i1", "00123")],
      IngredientBarcode: [own, barcode("foreign-tenant", "i1", "x", "r2"), barcode("foreign-parent", "other-live-ingredient", "y")],
    });

    const result = await restore(data);

    expect(result.restored.IngredientBarcode).toBe(1);
    expect(result.pruned).toEqual({ IngredientBarcode: 2 });
    expect(inserted()).toEqual([{ ...own, createdAt: new Date(createdAt) }]);
  });

  it("rejects a primary/alias ownership conflict before taking a pre-restore copy", async () => {
    const data = snapshot({ Ingredient: [ingredient("i1", "00123"), ingredient("i2", null)], IngredientBarcode: [barcode("conflict", "i2", "00123")] });

    await expect(restore(data)).rejects.toMatchObject({ code: "backup_version_unsupported" });

    expect(mocks.createBackup).not.toHaveBeenCalled();
    expect(mocks.db.$transaction).not.toHaveBeenCalled();
  });

  it("rejects duplicate code records instead of selecting an arbitrary owner", async () => {
    const data = snapshot({ Ingredient: [ingredient("i1", null), ingredient("i2", null)], IngredientBarcode: [barcode("a", "i1", "shared"), barcode("b", "i2", "shared")] });

    await expect(restore(data)).rejects.toMatchObject({ code: "backup_version_unsupported" });

    expect(mocks.createBackup).not.toHaveBeenCalled();
    expect(mocks.db.$transaction).not.toHaveBeenCalled();
  });

  it("rejects a malformed modern table instead of treating it as a legacy snapshot", async () => {
    const data = snapshot({ Ingredient: [ingredient("i1", "00123")] });
    data.tables.IngredientBarcode = null as unknown as Record<string, unknown>[];

    await expect(restore(data)).rejects.toMatchObject({ code: "backup_missing_tables", details: { missing: ["IngredientBarcode"] } });

    expect(mocks.createBackup).not.toHaveBeenCalled();
    expect(mocks.db.$transaction).not.toHaveBeenCalled();
  });
});

 describe('credit note fiscal history restore protection',()=>{
 it('rejects a restore before backup/deletes when notes exist',async()=>{
 mocks.backupFind.mockResolvedValue({restaurantId:'r1',data:snapshot()});
 mocks.creditCount.mockResolvedValue(1);
 await expect(restoreSnapshot({restaurantId:'r1',backupId:'b'})).rejects.toThrow('backup_fiscal_history_protected');
 expect(mocks.createBackup).not.toHaveBeenCalled();
 });
 it('rejects a restore when support documents exist (live or in the snapshot)',async()=>{
 mocks.backupFind.mockResolvedValue({restaurantId:'r1',data:snapshot()});
 mocks.supportDocCount.mockResolvedValue(1);
 await expect(restoreSnapshot({restaurantId:'r1',backupId:'b'})).rejects.toThrow('backup_fiscal_history_protected');
 mocks.supportDocCount.mockResolvedValue(0);
 mocks.backupFind.mockResolvedValue({restaurantId:'r1',data:snapshot({SupportDocument:[{id:'ds'}]})});
 await expect(restoreSnapshot({restaurantId:'r1',backupId:'b'})).rejects.toThrow('backup_fiscal_history_protected');
 expect(mocks.createBackup).not.toHaveBeenCalled();
 });
 it('rejects a snapshot containing credit notes even if live notes absent',async()=>{
 mocks.backupFind.mockResolvedValue({restaurantId:'r1',data:snapshot({CreditNote:[{id:'note'}]})});
 await expect(restoreSnapshot({restaurantId:'r1',backupId:'b'})).rejects.toThrow('backup_fiscal_history_protected');
 });
 });

 it('restores older complete backups without the newly introduced empty credit-note table',async()=>{
  const data=snapshot();delete data.tables.CreditNote;delete data.tables.SupportDocument;
  mocks.backupFind.mockResolvedValue({restaurantId:'r1',data});
  await expect(restoreSnapshot({restaurantId:'r1',backupId:'old'})).resolves.toBeDefined();
 });
