import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { BackupError } from "./errors";
import type { SnapshotRow } from "./serialize";
import { SNAPSHOT_VERSION, type Client } from "./snapshot";
import { BLOCK_VERSION } from "./storage";

const decompress = promisify(gunzip);
const PACKED_BATCH_SIZE = 64;

type Header = {
  revision: string;
  sizeBytes: number;
  restaurantId: string;
  version: number;
  restaurant: SnapshotRow;
  takenAt: string;
  compressed: string[] | null;
  tableCounts: Record<string, number>;
  // Number of array elements (rows in v1, blocks for compressed tables).
  lengths: Record<string, number | null>;
};

export type ReadTable = (name: string) => AsyncIterable<SnapshotRow[]>;

export function backupHeaderQuery(restaurantId: string, backupId: string) {
  // An empty JSON path returns the whole detoasted value. Merely selecting
  // "data" would retain the TOAST pointer and decompress it per operator.
  // OFFSET 0 keeps PostgreSQL from inlining either expensive projection.
  return Prisma.sql`
    SELECT revision, "sizeBytes", "tableCounts", version, "restaurantId", restaurant, "takenAt", compressed,
      CASE WHEN jsonb_typeof(tables) = 'object' THEN (
        SELECT coalesce(jsonb_object_agg(key, CASE WHEN jsonb_typeof(value) = 'array'
          THEN jsonb_array_length(value) END), '{}'::jsonb)
        FROM jsonb_each(tables)
      ) END AS lengths
    FROM (
      SELECT revision, "sizeBytes", "tableCounts", doc->'version' AS version,
        doc->>'restaurantId' AS "restaurantId", doc->'restaurant' AS restaurant,
        doc->>'takenAt' AS "takenAt", doc->'compressed' AS compressed, doc->'tables' AS tables
      FROM (
        SELECT xmin::text AS revision, "sizeBytes", "tableCounts", data #> '{}' AS doc
        FROM "RestaurantBackup" WHERE id = ${backupId} AND "restaurantId" = ${restaurantId}
        OFFSET 0
      ) snapshot
      OFFSET 0
    ) header`;
}

export async function readBackup(restaurantId: string, backupId: string) {
  const [header] = await db.$queryRaw<Header[]>(backupHeaderQuery(restaurantId, backupId));
  if (!header) throw new BackupError("backup_not_found");
  const { version, lengths, tableCounts, revision } = header;
  if (!lengths || header.restaurantId !== restaurantId ||
      (version !== SNAPSHOT_VERSION && version !== BLOCK_VERSION) ||
      (version === BLOCK_VERSION && !Array.isArray(header.compressed))) {
    throw new BackupError("backup_version_unsupported");
  }
  const compressed = new Set(version === BLOCK_VERSION ? header.compressed : []);
  if (version === BLOCK_VERSION) {
    if (!tableCounts || [...compressed, ...Object.keys(tableCounts)].some(name => !(name in lengths))) {
      throw new BackupError("backup_version_unsupported");
    }
    for (const [name, length] of Object.entries(lengths)) {
      const count = tableCounts[name];
      if (!Number.isSafeInteger(count) || (compressed.has(name) ? !length || count < length : count !== length)) {
        throw new BackupError("backup_version_unsupported");
      }
    }
  }

  // A purge, deletion or replacement between preflight and restore must abort
  // before any deletion. Hold the source row for all subsequent cursors.
  async function lock(tx: Client) {
    const found = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "RestaurantBackup"
      WHERE id = ${backupId} AND "restaurantId" = ${restaurantId} AND xmin::text = ${revision} FOR SHARE`;
    if (!found.length) throw new BackupError("backup_not_found");
  }

  async function* batches(tx: Client, name: string): AsyncGenerator<SnapshotRow[]> {
    if (!lengths[name]) return;
    // A single cursor per table avoids re-expanding the entire legacy JSONB
    // for every page. Fetch text, never an unbounded Prisma Json field.
    await tx.$executeRaw`DECLARE backup_rows NO SCROLL CURSOR FOR
      SELECT value::text AS body FROM "RestaurantBackup" b,
        LATERAL jsonb_array_elements(b.data->'tables'->${name}::text) AS items(value)
      WHERE b.id = ${backupId} AND b."restaurantId" = ${restaurantId} AND b.xmin::text = ${revision}`;
    let count = 0;
    const packed = compressed.has(name);
    const small = packed || name === "DianDocument" || name === "SupportDocument" || name === "BreBCharge";
    try {
      for (;;) {
        const items = small
          ? await tx.$queryRaw<{ body: string }[]>`FETCH FORWARD 1 FROM backup_rows`
          : await tx.$queryRaw<{ body: string }[]>`FETCH FORWARD 256 FROM backup_rows`;
        if (!items.length) break;
        let rows: SnapshotRow[];
        if (packed) {
          try {
            const bytes = Buffer.from(JSON.parse(items[0].body), "base64");
            const json = await decompress(bytes, { maxOutputLength: header.sizeBytes });
            const block = JSON.parse(json.toString("utf8"));
            if (block.restaurantId !== restaurantId || block.name !== name || block.offset !== count ||
                !Array.isArray(block.rows) || !block.rows.length || count + block.rows.length > tableCounts[name]) {
              throw new BackupError("backup_version_unsupported");
            }
            rows = block.rows;
          } catch {
            throw new BackupError("backup_version_unsupported");
          }
        } else {
          rows = items.map(item => JSON.parse(item.body));
        }
        if (rows.some(row => !row || typeof row !== "object" || Array.isArray(row))) {
          throw new BackupError("backup_version_unsupported");
        }
        count += rows.length;
        // A 1 MiB gzip input block can hold thousands of rows. Keep the
        // ORM insert batches independent of the storage format.
        if (packed && rows.length > PACKED_BATCH_SIZE) {
          for (let i = 0; i < rows.length; i += PACKED_BATCH_SIZE) {
            yield rows.slice(i, i + PACKED_BATCH_SIZE);
          }
        } else {
          yield rows;
        }
      }
    } finally {
      await tx.$executeRaw`CLOSE backup_rows`;
    }
    if (count !== (packed ? tableCounts[name] : lengths[name])) throw new BackupError("backup_version_unsupported");
  }

  // Barcode compatibility must be checked before taking pre_restore. Retain
  // only identity/ownership columns, never the ingredient history or photos.
  const ingredients: SnapshotRow[] = [];
  const barcodes: SnapshotRow[] = [];
  if (lengths.Ingredient || lengths.IngredientBarcode) {
    await db.$transaction(async tx => {
      for await (const rows of batches(tx, "Ingredient")) {
        for (const { id, restaurantId, barcode, createdAt } of rows) ingredients.push({ id, restaurantId, barcode, createdAt });
      }
      for await (const rows of batches(tx, "IngredientBarcode")) barcodes.push(...rows);
    }, { timeout: 600_000, maxWait: 30_000 });
  }
  return { ...header, ingredients, barcodes, lock, batches };
}

export type BackupSource = Awaited<ReturnType<typeof readBackup>>;
