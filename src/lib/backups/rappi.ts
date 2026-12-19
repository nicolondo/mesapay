import { lockStock } from "@/lib/orderLock";
import { BackupError } from "./errors";
import type { Client, SnapshotData } from "./snapshot";
import { tenantModel } from "./tables";
import { serializeRow, type SnapshotRow } from "./serialize";

// El estado remoto no puede restaurarse. Mantener en sitio el grafo de cocina,
// incluso si la copia es anterior a la mesa -1 o ya contenía un estado obsoleto.
// Sólo las FK de catálogo (SET NULL/CASCADE) necesitan recomponerse al final.
export async function protectRappi(tx: Client, restaurantId: string, tables: SnapshotData["tables"]) {
  const saved = new Set(tables.Order.filter(o => o.isRappi).map(o => o.id));
  const stores = await tx.rappiStore.findMany({ where: { restaurantId }, take: 1, select: { id: true } });
  if (!stores.length && !saved.size) return null;

  await lockStock(tx, restaurantId);
  const orders = await tx.order.findMany({
    where: { restaurantId, isRappi: true }, select: { id: true, tableId: true },
  });
  const ids = orders.map(o => o.id);
  const live = new Set<unknown>(ids);
  const tableIds = [...new Set(orders.map(o => o.tableId))];
  const keep = new Map<string, object>([
    ["Order", { isRappi: true }], ["Table", { id: { in: tableIds } }],
    ...["OrderItem", "Payment", "Round"].map(name => [name, { order: { isRappi: true } }] as const),
  ]);
  const protectedOrder = (id: unknown) => saved.has(id) || live.has(id);
  tables.Order = tables.Order.filter(o => !protectedOrder(o.id));
  for (const name of ["OrderItem", "Round", "Payment", "PrintJob"])
    tables[name] = tables[name].filter(row => !protectedOrder(row.orderId));
  tables.Table = tables.Table.filter(t => !tableIds.includes(String(t.id)));

  const fail = () => { throw new BackupError("backup_rappi_history_protected"); };
  if (tableIds.length && tables.Table.some(t => t.number === -1)) fail();

  // Bloquear los acuses de impresión y los cambios de mapeo mientras se
  // sustituyen impresoras y carta. Ningún trabajo ya impreso se reencola.
  await tx.$queryRaw`SELECT id FROM "PrintJob" WHERE "restaurantId" = ${restaurantId}
    AND "orderId" IN (SELECT id FROM "Order" WHERE "restaurantId" = ${restaurantId} AND "isRappi") FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "RappiMapping" WHERE "restaurantId" = ${restaurantId} FOR UPDATE`;
  const mappings = await tx.rappiMapping.findMany({ where: { restaurantId } });
  const menuIds = new Set(tables.MenuItem.map(m => m.id));
  if (mappings.some(m => !menuIds.has(m.menuItemId))) fail();
  const links = await tx.orderItem.findMany({
    where: { order: { restaurantId, isRappi: true }, menuItemId: { not: null } },
    select: { id: true, menuItemId: true },
  });
  const printerIds = new Set(tables.Printer.map(p => p.id));
  const jobs = await tx.printJob.findMany({ where: { restaurantId, orderId: { in: ids } } });
  if (jobs.some(job => !printerIds.has(job.printerId))) fail();
  for (const job of jobs) tables.PrintJob.push(serializeRow(tenantModel("PrintJob")!.fields, job));

  // Mantener movimientos y ajustar el saldo sólo por la diferencia con la
  // copia. Repetir una restauración no vuelve a consumir las recetas.
  const ingredients = new Set(tables.Ingredient.map(row => row.id));
  const levels = new Map(tables.StockLevel.map(row => [row.ingredientId, row]));
  function adjust(m: SnapshotRow, sign: number) {
    const key = m.ingredientId;
    if (!ingredients.has(key)) fail();
    let level = levels.get(key);
    if (!level) {
      level = { restaurantId, ingredientId: key, qtyBase: 0, totalValueCents: 0 };
      tables.StockLevel.push(level);
      levels.set(key, level);
    }
    level.qtyBase = Number(level.qtyBase) + sign * Number(m.qtyBase);
    level.totalValueCents = Number(level.totalValueCents) + sign * Number(m.valueCents);
  }
  tables.StockMovement = tables.StockMovement.filter(row => {
    if (!protectedOrder(row.orderId)) return true;
    adjust(row, -1);
    return false;
  });
  const movements = await tx.stockMovement.findMany({ where: { restaurantId, order: { restaurantId, isRappi: true } } });
  for (const movement of movements) {
    adjust(movement, 1);
    tables.StockMovement.push(serializeRow(tenantModel("StockMovement")!.fields, movement));
  }

  return {
    keep,
    async relink() {
      if (mappings.length) await tx.rappiMapping.createMany({ data: mappings });
      const groups = new Map<string, string[]>();
      for (const { id, menuItemId } of links) {
        if (!menuItemId || !menuIds.has(menuItemId)) continue;
        if (!groups.has(menuItemId)) groups.set(menuItemId, []);
        groups.get(menuItemId)!.push(id);
      }
      for (const [menuItemId, itemIds] of groups)
        await tx.orderItem.updateMany({ where: { id: { in: itemIds }, order: { restaurantId, isRappi: true } }, data: { menuItemId } });
    },
  };
}
