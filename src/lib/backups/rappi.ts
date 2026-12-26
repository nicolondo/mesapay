import { lockStock } from "@/lib/orderLock";
import { BackupError } from "./errors";
import type { Client } from "./snapshot";
import type { ReadTable } from "./reader";
import { tenantModel } from "./tables";
import { serializeRow, type SnapshotRow } from "./serialize";

// Los cursores conservan la vista previa al borrado. No materializar en Node
// todos los tickets de impresión ni el historial de movimientos en vivo.
async function* liveRows(tx: Client, name: "PrintJob" | "StockMovement") {
  const fields = tenantModel(name)!.fields;
  for (;;) {
    const rows = name === "PrintJob"
      ? await tx.$queryRaw<SnapshotRow[]>`FETCH FORWARD 128 FROM live_jobs`
      : await tx.$queryRaw<SnapshotRow[]>`FETCH FORWARD 128 FROM live_movements`;
    if (!rows.length) return;
    yield rows.map(row => serializeRow(fields, row));
  }
}

// El estado remoto no puede restaurarse. Mantener en sitio el grafo de cocina,
// incluso si la copia es anterior a la mesa -1 o ya contenía un estado obsoleto.
export async function protectRappi(tx: Client, restaurantId: string, read: ReadTable) {
  const protectedIds = new Set<unknown>();
  for await (const rows of read("Order")) {
    for (const row of rows) if (row.isRappi) protectedIds.add(row.id);
  }
  const stores = await tx.rappiStore.findMany({ where: { restaurantId }, take: 1, select: { id: true } });
  if (!stores.length && !protectedIds.size) return null;

  await lockStock(tx, restaurantId);
  const orders = await tx.order.findMany({
    where: { restaurantId, isRappi: true }, select: { id: true, tableId: true },
  });
  for (const order of orders) protectedIds.add(order.id);
  const tableIds = [...new Set(orders.map(o => o.tableId))];
  const keep = new Map<string, object>([
    ["Order", { isRappi: true }], ["Table", { id: { in: tableIds } }],
    ...["OrderItem", "Payment", "Round"].map(name => [name, { order: { isRappi: true } }] as const),
  ]);
  function include(name: string, row: SnapshotRow) {
    if (name === "Table") return !tableIds.includes(String(row.id));
    if (name === "Order") return !protectedIds.has(row.id);
    if (["OrderItem", "Round", "Payment", "PrintJob", "StockMovement"].includes(name))
      return !protectedIds.has(row.orderId);
    return true;
  }
  async function ids(name: string) {
    const set = new Set<unknown>();
    for await (const rows of read(name)) for (const row of rows) set.add(row.id);
    return set;
  }
  const fail = () => { throw new BackupError("backup_rappi_history_protected"); };
  if (tableIds.length) {
    for await (const rows of read("Table")) if (rows.some(t => t.number === -1 && include("Table", t))) fail();
  }

  // Bloquear los acuses de impresión y los cambios de mapeo mientras se
  // sustituyen impresoras y carta. Ningún trabajo ya impreso se reencola.
  await tx.$executeRaw`SELECT id FROM "PrintJob" WHERE "restaurantId" = ${restaurantId}
    AND "orderId" IN (SELECT id FROM "Order" WHERE "restaurantId" = ${restaurantId} AND "isRappi") FOR UPDATE`;
  await tx.$executeRaw`SELECT id FROM "RappiMapping" WHERE "restaurantId" = ${restaurantId} FOR UPDATE`;
  const mappings = await tx.rappiMapping.findMany({ where: { restaurantId } });
  const menuIds = await ids("MenuItem");
  if (mappings.some(m => !menuIds.has(m.menuItemId))) fail();
  await tx.$executeRaw`CREATE TEMP TABLE rappi_links ON COMMIT DROP AS
    SELECT i.id, i."menuItemId" FROM "OrderItem" i JOIN "Order" o ON o.id = i."orderId"
    WHERE o."restaurantId" = ${restaurantId} AND o."isRappi" AND i."menuItemId" IS NOT NULL`;
  const printerIds = await ids("Printer");
  await tx.$executeRaw`DECLARE live_jobs NO SCROLL CURSOR FOR
    SELECT j.* FROM "PrintJob" j JOIN "Order" o ON o.id = j."orderId"
    WHERE o."restaurantId" = ${restaurantId} AND j."restaurantId" = ${restaurantId} AND o."isRappi"`;

  // Mantener movimientos y ajustar el saldo sólo por la diferencia con la
  // copia. Repetir una restauración no vuelve a consumir las recetas.
  const ingredients = await ids("Ingredient");
  const levels = new Map<unknown, SnapshotRow>();
  for await (const rows of read("StockLevel")) for (const row of rows) levels.set(row.ingredientId, row);
  function adjust(m: SnapshotRow, sign: number) {
    const key = m.ingredientId;
    if (!ingredients.has(key)) fail();
    let level = levels.get(key);
    if (!level) {
      level = { restaurantId, ingredientId: key, qtyBase: 0, totalValueCents: 0 };
      levels.set(key, level);
    }
    level.qtyBase = Number(level.qtyBase) + sign * Number(m.qtyBase);
    level.totalValueCents = Number(level.totalValueCents) + sign * Number(m.valueCents);
  }
  for await (const rows of read("StockMovement")) {
    for (const row of rows) if (protectedIds.has(row.orderId)) adjust(row, -1);
  }
  const totals = await tx.stockMovement.groupBy({
    by: ["ingredientId"], where: { restaurantId, order: { restaurantId, isRappi: true } },
    _sum: { qtyBase: true, valueCents: true },
  });
  for (const m of totals) adjust({ ingredientId: m.ingredientId, ...m._sum }, 1);
  await tx.$executeRaw`DECLARE live_movements NO SCROLL CURSOR FOR
    SELECT m.* FROM "StockMovement" m JOIN "Order" o ON o.id = m."orderId"
    WHERE o."restaurantId" = ${restaurantId} AND m."restaurantId" = ${restaurantId} AND o."isRappi"`;

  return {
    keep,
    async *batches(name: string) {
      if (name === "StockLevel") {
        const rows = [...levels.values()];
        for (let i = 0; i < rows.length; i += 256) yield rows.slice(i, i + 256);
        return;
      }
      for await (const rows of read(name)) yield rows.filter(row => include(name, row));
      if (name === "PrintJob" || name === "StockMovement") {
        for await (const rows of liveRows(tx, name)) {
          if (name === "PrintJob" && rows.some(job => !printerIds.has(job.printerId))) fail();
          yield rows;
        }
      }
    },
    async relink() {
      if (mappings.length) await tx.rappiMapping.createMany({ data: mappings });
      await tx.$executeRaw`UPDATE "OrderItem" i SET "menuItemId" = m.id
        FROM pg_temp.rappi_links l JOIN "MenuItem" m ON m.id = l."menuItemId"
        WHERE i.id = l.id AND m."restaurantId" = ${restaurantId}
          AND i."orderId" IN (SELECT id FROM "Order" WHERE "restaurantId" = ${restaurantId} AND "isRappi")`;
    },
  };
}
