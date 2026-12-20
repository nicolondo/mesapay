import type { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { BackupError } from "./errors";
import { expiresAtFor } from "./retention";
import { serializeRow, type SnapshotRow } from "./serialize";
import { modelBatches } from "./cursor";
import { SNAPSHOT_VERSION, type Client } from "./snapshot";
import { LIVE_ONLY, restaurantFields, tenantModels } from "./tables";

const compress = promisify(gzip);
export const BLOCK_VERSION = 2;
const INLINE_LIMIT = 256 * 1024;

type Metadata = {
  restaurantId: string;
  kind: string;
  createdById?: string | null;
  note?: string | null;
};

/**
 * v1 for small snapshots. v2 has the same header and tables, except for
 * tables listed in "compressed": each element is a base64 gzip member
 * containing { restaurantId, name, offset, rows }. Never pass the whole tree to Prisma.
 * Only compressed blocks go into the temporary spool, private to this tx.
 */
export async function writeBackup(tx: Client, args: Metadata) {
  const { restaurantId } = args;
  const restaurant = await tx.restaurant.findUnique({ where: { id: restaurantId } });
  if (!restaurant) throw new BackupError("restaurant_not_found");
  const tables: Record<string, string[]> = {};
  const tableCounts: Record<string, number> = {};
  const compressed: string[] = [];
  let inline = 0;
  let payloadBytes = 0;

  function rowBytes(rows: string[]) {
    return rows.reduce((n, row) => n + Buffer.byteLength(row), rows.length - 1);
  }

  async function stage(name: string, offset: number, rows: string[]): Promise<void> {
    const prefix = JSON.stringify({ restaurantId, name, offset }).slice(0, -1) + ',"rows":[';
    const length = Buffer.byteLength(prefix) + rowBytes(rows) + 2;
    if (rows.length > 1 && length > 1024 * 1024) {
      const half = Math.floor(rows.length / 2);
      await stage(name, offset, rows.slice(0, half));
      await stage(name, offset + half, rows.slice(half));
      return;
    }
    // Write directly to a UTF-8 buffer. Joining a page into a JS string
    // first can double its size and promote it into V8's large-object space.
    const json = Buffer.alloc(length);
    let pos = json.write(prefix);
    for (const row of rows) {
      pos += json.write(row, pos);
      pos += json.write(",", pos);
    }
    json.write("]}", pos - 1);
    if (!compressed.length) {
      await tx.$executeRaw`CREATE TEMP TABLE backup_parts (
        model text, position integer, body text, PRIMARY KEY (model, position)
      ) ON COMMIT DROP`;
    }
    if (!offset) compressed.push(name);
    const body = (await compress(json)).toString("base64");
    await tx.$executeRaw`INSERT INTO pg_temp.backup_parts VALUES (${name}, ${offset}, ${body})`;
  }

  for (const model of tenantModels()) {
    const { name } = model;
    if (LIVE_ONLY.has(name)) continue;
    tables[name] = [];
    let count = 0;
    for await (const rows of modelBatches(tx, model, restaurantId)) {
      const bytes = rowBytes(rows);
      payloadBytes += bytes + (count ? 1 : 0);
      if (!count && inline + bytes <= INLINE_LIMIT) {
        tables[name] = rows;
        inline += bytes;
      } else {
        // At most one small batch was retained for this table.
        if (tables[name].length) {
          inline -= rowBytes(tables[name]);
          await stage(name, 0, tables[name]);
          tables[name] = [];
        }
        await stage(name, count, rows);
      }
      count += rows.length;
    }
    tableCounts[name] = count;
  }
  const now = new Date();
  const header = {
    version: SNAPSHOT_VERSION, takenAt: now.toISOString(), restaurantId,
    restaurant: serializeRow(restaurantFields(), restaurant as unknown as SnapshotRow),
    tables: Object.fromEntries(Object.keys(tables).map(name => [name, []])),
  };
  // Keep reporting the size of the logical v1 JSON, independent of compression.
  const sizeBytes = Buffer.byteLength(JSON.stringify(header)) + payloadBytes;
  const metadata = {
    restaurantId, kind: args.kind, createdById: args.createdById ?? null, note: args.note?.trim() || null,
    sizeBytes, tableCounts, createdAt: now, expiresAt: expiresAtFor(now),
  };
  const inlineTables = Object.fromEntries(Object.entries(tables).map(([name, rows]) => [name, rows.map(row => JSON.parse(row))]));
  if (!compressed.length) {
    const row = await tx.restaurantBackup.create({
      data: { ...metadata, data: { ...header, tables: inlineTables } as unknown as Prisma.InputJsonValue },
      select: { id: true },
    });
    return { id: row.id, sizeBytes, tableCounts, createdAt: now, expiresAt: metadata.expiresAt };
  }

  const id = randomUUID();
  const envelope = JSON.stringify({ ...header, version: BLOCK_VERSION, compressed });
  await tx.$executeRaw`
    INSERT INTO "RestaurantBackup"
      (id, "restaurantId", kind, "createdById", note, "sizeBytes", "tableCounts", "createdAt", "expiresAt", data)
    SELECT ${id}, ${restaurantId}, ${args.kind}, ${metadata.createdById}, ${metadata.note},
      ${sizeBytes}, ${JSON.stringify(tableCounts)}::jsonb, ${now}, ${metadata.expiresAt},
      jsonb_set(${envelope}::jsonb, '{tables}', ${JSON.stringify(inlineTables)}::jsonb || jsonb_object_agg(model, blocks))
    FROM (
      SELECT model, jsonb_agg(body ORDER BY position) AS blocks FROM pg_temp.backup_parts GROUP BY model
    ) grouped`;
  return { id, sizeBytes, tableCounts, createdAt: now, expiresAt: metadata.expiresAt };
}
