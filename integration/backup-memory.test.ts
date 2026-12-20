import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { Prisma } from "@prisma/client";
import { expect, it } from "vitest";
import { backupHeaderQuery, readBackup } from "../src/lib/backups/reader";
import { db } from "../src/lib/db";

const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(url.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(url.pathname)) {
  throw Error("Isolated local database required");
}

async function measure(...args: string[]) {
  const { stdout } = await promisify(execFile)(process.execPath, [
    "--import", "tsx", "integration/helpers/backup-memory.ts", ...args,
  ], { timeout: 120_000 });
  const stats = JSON.parse(stdout.trim().split("\n").at(-1)!);
  console.log("backup_memory_bytes", stats.rss, stats.heap);
  expect(stats.rss).toBeLessThan(300 * 1024 * 1024);
  expect(stats.heap).toBeLessThan(160 * 1024 * 1024);
  return stats.result;
}

async function seed(id: string) {
  await db.restaurant.create({ data: { id, slug: id, name: "Café", kushkiPrivateKeyEnc: "original" } });
  await db.table.create({ data: { id, restaurantId: id, number: 1, qrToken: id } });
  await db.$executeRaw`INSERT INTO "Order" (id, "restaurantId", "tableId", "shortCode", "updatedAt")
    SELECT ${id} || i, ${id}, ${id}, ${id} || i, now() FROM generate_series(1, 10000) i`;
  await db.$executeRaw`INSERT INTO "OrderItem" (id, "orderId", "nameSnapshot", "priceCentsSnapshot", "modifierSelections")
    SELECT ${id} || i, ${id} || (1+i%10000), 'Café con leche ' || i, 1250000, '{"extras":["azúcar"]}'::jsonb
    FROM generate_series(1, 20000) i`;
}

// Compare every column, including JSON, timestamps and nulls. Keep the result small.
const digest = (id: string) => db.$queryRaw`
  SELECT md5(string_agg(md5(t::text), '' ORDER BY t.id)) AS tables FROM "Table" t WHERE t."restaurantId" = ${id}
  UNION ALL SELECT md5(string_agg(md5(o::text), '' ORDER BY o.id)) FROM "Order" o WHERE o."restaurantId" = ${id}
  UNION ALL SELECT md5(string_agg(md5(i::text), '' ORDER BY i.id)) FROM "OrderItem" i
    JOIN "Order" o ON o.id = i."orderId" WHERE o."restaurantId" = ${id}`;

it("bounds RSS across large tenants, preserves their data and keeps rotated keys", async () => {
  const ids = [randomUUID(), randomUUID()];
  const [id, other] = ids;
  try {
    for (const tenant of ids) await seed(tenant);
    const before = await digest(id);
    const untouched = await digest(other);
    const daily = await measure();
    expect(daily.created).toBeGreaterThanOrEqual(2);
    expect(daily.failed).toBe(0);
    const copy = await db.restaurantBackup.findFirstOrThrow({
      where: { restaurantId: id, kind: "auto" }, select: { id: true, tableCounts: true },
    });
    expect(copy.tableCounts).toMatchObject({ Order: 10000, OrderItem: 20000 });
    await db.order.deleteMany({ where: { restaurantId: id } });
    await db.restaurant.update({ where: { id }, data: { kushkiPrivateKeyEnc: "rotated", name: "Changed" } });
    const restored = await measure(id, copy.id);
    expect(restored.pruned).toEqual({});
    expect(restored.restored).toEqual(copy.tableCounts);
    expect(await digest(id)).toEqual(before);
    expect(await digest(other)).toEqual(untouched);
    expect(await db.restaurant.findUnique({ where: { id } })).toMatchObject({ name: "Café", kushkiPrivateKeyEnc: "rotated" });
  } finally {
    const where = { restaurantId: { in: ids } };
    await db.order.deleteMany({ where });
    await db.restaurant.deleteMany({ where: { id: { in: ids } } });
    await db.platformEvent.deleteMany({ where });
    await db.$disconnect();
  }
}, 300_000);

it("restores cross-page references from v1 and v2 and rolls back a truncated block sequence", async () => {
  const { createBackup, restoreSnapshot, takeSnapshot } = await import("../src/lib/backups");
  const restaurantId = randomUUID();
  const parentId = "z" + restaurantId;
  const childId = "a" + restaurantId;
  try {
    await db.restaurant.create({ data: { id: restaurantId, slug: restaurantId, name: "Panadería" } });
    await db.category.create({ data: { id: parentId, restaurantId, slug: "parent", label: "Parent" } });
    // Force two gzip blocks so removing block 1 exercises rollback mid-restore.
    await db.category.createMany({ data: Array.from({ length: 260 }, (_, i) => ({
      id: childId + i, restaurantId, slug: "child-" + i, label: "Child ".repeat(700) + i, parentId,
    })) });
    const expense = { restaurantId, category: "Servicios", amountCents: 2500, date: new Date() };
    await db.expense.create({ data: { ...expense, id: parentId, recurring: true } });
    await db.expense.create({ data: { ...expense, id: childId, templateId: parentId } });
    await db.budget.create({ data: {
      restaurantId, year: 2026, accountCode: "110505", monthlyCents: BigInt("9007199254740991"),
    } });
    await db.dianDocument.createMany({ data: Array.from({ length: 5 }, (_, i) => ({
      restaurantId, state: "accepted", responseXml: "<Test>á</Test>", xmlZip: new Uint8Array(1234).fill(i),
      issuedAt: new Date("2026-09-01T12:34:56.789Z"),
    })) });
    const original = await takeSnapshot(restaurantId);
    const legacy = await db.restaurantBackup.create({
      data: {
        ...original, data: JSON.parse(JSON.stringify(original.data)), restaurantId,
        kind: "manual", expiresAt: new Date(Date.now() + 86_400_000),
      },
      select: { id: true },
    });
    const packed = await createBackup({ restaurantId, kind: "manual" });
    expect(packed.sizeBytes).toBe(original.sizeBytes);
    for (const { id } of [legacy, packed]) {
      await db.category.deleteMany({ where: { restaurantId } });
      await db.expense.deleteMany({ where: { restaurantId } });
      await restoreSnapshot({ restaurantId, backupId: id });
      const after = await takeSnapshot(restaurantId);
      expect(after.data.tables).toEqual(original.data.tables);
      expect({ ...after.data.restaurant, updatedAt: null }).toEqual({ ...original.data.restaurant, updatedAt: null });
    }

    await db.$executeRaw`UPDATE "RestaurantBackup" SET data = data #- '{tables,Category,1}' WHERE id = ${packed.id}`;
    await db.category.update({ where: { id: parentId }, data: { label: "Still here" } });
    await expect(restoreSnapshot({ restaurantId, backupId: packed.id })).rejects.toMatchObject({ code: "backup_version_unsupported" });
    expect(await db.category.findUnique({ where: { id: parentId } })).toMatchObject({ label: "Still here" });
    expect(await db.category.count({ where: { restaurantId } })).toBe(261);
  } finally {
    await db.restaurant.deleteMany({ where: { id: restaurantId } });
    await db.$disconnect();
  }
}, 60_000);

it("reads a large v1 header with one TOAST fetch, including the array lengths", async () => {
  const id = randomUUID();
  // Compare buffer accesses to one known read of this toasted value. Include
  // cache hits so this also detects repeated decompression on a warm server.
  async function buffers(query: Prisma.Sql) {
    const [row] = await db.$queryRaw<{ "QUERY PLAN": { Plan: Record<string, number> }[] }[]>
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`;
    const plan = row["QUERY PLAN"][0].Plan;
    return plan["Shared Hit Blocks"] + plan["Shared Read Blocks"];
  }
  try {
    await db.restaurant.create({ data: { id, slug: id, name: "Café" } });
    await db.$executeRaw`INSERT INTO "RestaurantBackup"
      (id, "restaurantId", kind, "sizeBytes", "tableCounts", data, "expiresAt")
      SELECT ${id}, ${id}, 'manual', octet_length(doc::text), '{"Order":16000}', doc, now() + interval '1 day'
      FROM (SELECT jsonb_build_object('version', 1, 'restaurantId', ${id}::text, 'restaurant', '{}'::jsonb,
        'tables', jsonb_build_object('Order', jsonb_agg(jsonb_build_object('id', md5(i::text))))) AS doc
        FROM generate_series(1, 16000) i) s`;
    const once = await buffers(Prisma.sql`SELECT data->'version' FROM "RestaurantBackup"
      WHERE id = ${id} AND "restaurantId" = ${id}`);
    const query = backupHeaderQuery(id, id);
    const actual = await buffers(query);
    console.log("backup_header_buffers", { once, actual });
    expect(once).toBeGreaterThan(10);
    expect(actual).toBeLessThan(once * 1.5);
    expect(await db.$queryRaw(query)).toMatchObject([{ version: 1, restaurantId: id, lengths: { Order: 16000 } }]);
  } finally {
    await db.restaurant.deleteMany({ where: { id } });
    await db.$disconnect();
  }
});

it("groups ordinary pages up to 1 MiB, keeps binary batches small and still reads 32-row v2", async () => {
  const { createBackup, restoreSnapshot, takeSnapshot } = await import("../src/lib/backups");
  const restaurantId = randomUUID();
  try {
    await db.restaurant.create({ data: { id: restaurantId, slug: restaurantId, name: "Café" } });
    await db.category.createMany({ data: Array.from({ length: 625 }, (_, i) => ({
      id: restaurantId + i, restaurantId, slug: "cat-" + i, label: "Café 🍔".repeat(200) + i,
    })) });
    await db.dianDocument.createMany({ data: Array.from({ length: 9 }, (_, i) => ({
      restaurantId, state: "accepted", xmlZip: new Uint8Array(i === 4 ? 850_000 : 256).fill(i),
    })) });
    await db.breBCharge.createMany({ data: Array.from({ length: 9 }, (_, i) => ({
      restaurantId, mode: "mock", amountCents: 12345, qrImage: "data:image/png;base64," + Buffer.alloc(200, i).toString("base64"),
    })) });
    const original = await takeSnapshot(restaurantId);
    const fresh = await createBackup({ restaurantId, kind: "manual" });
    const [copy] = await db.$queryRaw<{ categories: string[]; docs: string[]; qr: string[] }[]>`
      SELECT data->'tables'->'Category' AS categories, data->'tables'->'DianDocument' AS docs,
        data->'tables'->'BreBCharge' AS qr
      FROM "RestaurantBackup" WHERE id = ${fresh.id}`;
    const decode = (value: string) => gunzipSync(Buffer.from(value, "base64"));
    const parts = copy.categories.map(decode);
    expect(parts).toHaveLength(2);
    expect(parts[0].length).toBeGreaterThan(950 * 1024);
    expect(parts.every(p => p.length <= 1024 * 1024)).toBe(true);
    expect(copy.qr.map(v => JSON.parse(decode(v).toString()).rows.length)).toEqual([4, 4, 1]);
    const docs = copy.docs.map(decode);
    expect(docs.some(p => p.length > 1024 * 1024)).toBe(true);
    for (const part of docs) {
      expect(JSON.parse(part.toString()).rows.length).toBeLessThanOrEqual(part.length > 1024 * 1024 ? 1 : 4);
    }

    const source = await readBackup(restaurantId, fresh.id);
    await db.$transaction(async tx => {
      let count = 0;
      for await (const batch of source.batches(tx, "Category")) {
        expect(batch.length).toBeLessThanOrEqual(64);
        count += batch.length;
      }
      expect(count).toBe(625);
    });

    // Repack just this table as produced by the previous v2 writer.
    const rows = original.data.tables.Category;
    const old: string[] = [];
    for (let offset = 0; offset < rows.length; offset += 32) {
      old.push(gzipSync(JSON.stringify({
        restaurantId, name: "Category", offset, rows: rows.slice(offset, offset + 32),
      })).toString("base64"));
    }
    for (const legacy of [false, true]) {
      if (legacy) await db.$executeRaw`UPDATE "RestaurantBackup"
        SET data = jsonb_set(data, '{tables,Category}', ${JSON.stringify(old)}::jsonb) WHERE id = ${fresh.id}`;
      await db.category.deleteMany({ where: { restaurantId } });
      await db.dianDocument.deleteMany({ where: { restaurantId } });
      const result = await restoreSnapshot({ restaurantId, backupId: fresh.id });
      expect(result.pruned).toEqual({});
      expect((await takeSnapshot(restaurantId)).data.tables).toEqual(original.data.tables);
    }
  } finally {
    await db.restaurant.deleteMany({ where: { id: restaurantId } });
    await db.$disconnect();
  }
}, 60_000);
