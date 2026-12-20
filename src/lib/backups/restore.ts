import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { bogotaBusinessDateIso } from "@/lib/bogota";
import { protectRappi } from "./rappi";
import { BackupError } from "./errors";
import { deserializeRow, type SnapshotRow } from "./serialize";
import { createBackup } from "./service";
import { delegate, SNAPSHOT_VERSION, type Client, type SnapshotData } from "./snapshot";
import {
  backupModelNames,
  delegateName,
  ownerWhere,
  RESTAURANT_MODEL,
  restaurantFields,
  tenantModels,
  topologicalOrder,
  type ForeignKey,
  type TenantModel,
} from "./tables";

/**
 * Columnas de `Restaurant` que NO se pisan al restaurar. La fila nunca se
 * borra: se actualiza con lo que trae la copia, salvo esto.
 *
 *   - Identidad de la fila: id, slug (es la URL pública), createdAt,
 *     updatedAt (lo pone Prisma).
 *   - Credenciales y alta de pagos con Kushki: llaves, secretos cifrados,
 *     modo, estado del onboarding y datos bancarios. Una llave rotada no
 *     puede volver atrás desde una copia — misma regla que DianConfig y
 *     KushkiDocument, que no se respaldan (ver tables.ts).
 *   - Contrato con la plataforma: plan, precio, vencimiento, suspensión,
 *     recordatorios, grupo, razón social compartida, comercial asignado,
 *     módulos y medios de pago habilitados, cupos de IA. Los administra el
 *     admin de plataforma; restaurar los datos del comercio no puede
 *     des-suspenderlo ni cambiarle el plan.
 */
export const RESTAURANT_SKIPPED_COLUMNS: ReadonlySet<string> = new Set([
  "id",
  "slug",
  "createdAt",
  "updatedAt",
  "kushkiMerchantId",
  "kushkiPublicKey",
  "kushkiPrivateKeyEnc",
  "kushkiWebhookSecretEnc",
  "kushkiPayoutPublicKey",
  "kushkiPayoutPrivateKeyEnc",
  // Comercio Bre-B: credenciales de plataforma, como las de arriba.
  "kushkiBreBMerchantId",
  "kushkiBreBMerchantName",
  "kushkiBreBPublicKey",
  "kushkiBreBPrivateKeyEnc",
  "kushkiBreBWebhookSecretEnc",
  "cloudTerminalBusinessCode",
  "kushkiMode",
  "kushkiCard3ds",
  "kushkiOnboardingStatus",
  "kushkiOnboardingNotes",
  "kushkiSubmittedAt",
  "kushkiActivatedAt",
  "bankInfo",
  "autoDispersePolicy",
  "plan",
  "monthlyPriceCents",
  "periodEndsAt",
  "suspended",
  "lastReminderSentAt",
  "lastReminderKind",
  "groupId",
  "legalEntityId",
  "menuMode",
  "salesRepUserId",
  "salesRepCommissionBps",
  "enabledModules",
  "enabledPaymentMethods",
  "aiInsightsEnabled",
  "aiDailyMessageLimit",
]);

/**
 * Consecutivos que sólo pueden crecer: los números de comprobante ya
 * emitidos (a la DIAN o impresos) después de la copia quedan quemados; si
 * el contador volviera atrás se repetirían. Igual el consecutivo interno de
 * gastos (G-0001): un número ya usado no se vuelve a dar.
 */
export const RESTAURANT_MONOTONIC_COLUMNS = ["invoiceNextNumber", "expenseNextNumber"] as const;

export const RESTORE_TX_OPTIONS = { timeout: 10 * 60_000, maxWait: 30_000 };
/** Palabra exacta que el operador tiene que escribir para restaurar (la valida el servidor). */
export const RESTORE_CONFIRM_WORD = "RESTAURAR";
/** Tope de parámetros por INSERT (Postgres admite 65535). */
const MAX_PARAMS_PER_INSERT = 30_000;
const IN_CHUNK = 1000;

/** Older snapshots only had Ingredient.barcode. Preserve all backed-up
 * aliases and fill missing primary records before disabling the sync trigger.
 * Ambiguous ownership is rejected before making any destructive writes. */
function completeIngredientBarcodes(data: SnapshotData, restaurantId: string): SnapshotRow[] {
  const stored = data.tables.IngredientBarcode;
  if ("IngredientBarcode" in data.tables && !Array.isArray(stored)) {
    throw new BackupError("backup_missing_tables", { missing: ["IngredientBarcode"] });
  }
  const ingredients = Array.isArray(data.tables.Ingredient)
    ? data.tables.Ingredient.filter((row) => row.restaurantId === restaurantId)
    : [];
  const ingredientIds = new Set(ingredients.map((row) => row.id));
  const rows = stored ?? [];
  const owners = new Map<unknown, unknown>();
  for (const row of rows) {
    // Keep these rows until the restore filter can report them as pruned.
    if (row.restaurantId !== restaurantId || !ingredientIds.has(row.ingredientId)) continue;
    if (typeof row.barcode !== "string" || !row.barcode || owners.has(row.barcode)) {
      throw new BackupError("backup_version_unsupported");
    }
    owners.set(row.barcode, row.ingredientId);
  }
  const primaryRows: SnapshotRow[] = [];
  for (const ingredient of ingredients) {
    if (ingredient.barcode == null) continue;
    if (typeof ingredient.barcode !== "string" || !ingredient.barcode) {
      throw new BackupError("backup_version_unsupported");
    }
    if (owners.has(ingredient.barcode)) {
      if (owners.get(ingredient.barcode) !== ingredient.id) throw new BackupError("backup_version_unsupported");
      continue;
    }
    owners.set(ingredient.barcode, ingredient.id);
    primaryRows.push({
      id: randomUUID(), restaurantId, ingredientId: ingredient.id, barcode: ingredient.barcode,
      createdAt: typeof ingredient.createdAt === "string" ? ingredient.createdAt : data.takenAt,
    });
  }
  return [...rows, ...primaryRows];
}

export type RestoreResult = {
  /** Filas insertadas por tabla. */
  restored: Record<string, number>;
  /** Filas de la copia descartadas por apuntar a algo que ya no existe. */
  pruned: Record<string, number>;
  preRestoreBackupId: string;
};

/**
 * Reemplaza TODOS los datos del comercio por los de una copia.
 *
 *   1. La copia tiene que ser de este comercio y de una versión conocida.
 *   2. Guardia de cobertura: si hoy hay una tabla del comercio que la
 *      copia no trae, se aborta — nunca se restaura a medias (esa tabla se
 *      borraría sin reinsertarse).
 *   3. Se guarda una copia `pre_restore` del estado actual, ANTES y fuera
 *      de la transacción, para poder deshacer la restauración.
 *   4. En una sola transacción: lock por comercio, `SET LOCAL
 *      app.restoring = '1'` (los triggers de negocio `reserve_payment` y
 *      `order_event` salen temprano con ese GUC — ver la migración
 *      20260918000100_restore_bypass_triggers: el snapshot es consistente
 *      por construcción y esos triggers están hechos para operaciones
 *      incrementales, no para recargar un estado completo; las FKs y los
 *      CHECK siguen activos), borrar hijos→padres, insertar padres→hijos
 *      (saneando referencias a usuarios u otras filas de plataforma que ya
 *      no existen: nulable → null, obligatoria → se omite la fila y sus
 *      hijos) y actualizar la fila `Restaurant` (nunca se borra). El GUC es
 *      local a la transacción: muere con ella, con o sin commit, así que
 *      no hay nada que revertir y no toma locks sobre ninguna tabla.
 */
export async function restoreSnapshot(args: {
  restaurantId: string;
  backupId: string;
  actorId?: string | null;
}): Promise<RestoreResult> {
  const backup = await db.restaurantBackup.findUnique({
    where: { id: args.backupId },
    select: { restaurantId: true, data: true },
  });
  if (!backup || backup.restaurantId !== args.restaurantId) throw new BackupError("backup_not_found");

  const data = backup.data as unknown as SnapshotData | null;
  if (
    !data ||
    data.version !== SNAPSHOT_VERSION ||
    data.restaurantId !== args.restaurantId ||
    typeof data.tables !== "object" ||
    data.tables === null
  ) {
    throw new BackupError("backup_version_unsupported");
  }

  // Fiscal credit reservations and their global sequence cannot be rolled back.
  // Lo mismo con los documentos soporte y sus notas de ajuste: un número ya
  // transmitido a la DIAN no puede desaparecer ni repetirse.
  if (
    data.tables.CreditNote?.length ||
    data.tables.SupportDocument?.length ||
    await db.creditNote.count({ where: { restaurantId: args.restaurantId } }) ||
    await db.supportDocument.count({ where: { restaurantId: args.restaurantId } })
  ) {
    throw new BackupError("backup_fiscal_history_protected");
  }

  // Additive tables absent from older snapshots start empty. CreditNote is
  // safe only after the live-history guard (rechecked under lock below).
  const compatibleData: SnapshotData = {
    ...data,
    tables: {
      ...data.tables,
      ...(!("CreditNote" in data.tables) ? { CreditNote: [] } : {}),
      ...(!("SupportDocument" in data.tables) ? { SupportDocument: [] } : {}),
      ...(!("SupplierInvoiceAlias" in data.tables) ? { SupplierInvoiceAlias: [] } : {}),
      IngredientBarcode: completeIngredientBarcodes(data, args.restaurantId),
    },
  };
  const missing = backupModelNames().filter((name) => !Array.isArray(compatibleData.tables[name]));
  if (!data.restaurant || typeof data.restaurant !== "object") missing.unshift(RESTAURANT_MODEL);
  if (missing.length) throw new BackupError("backup_missing_tables", { missing });

  const pre = await createBackup({
    restaurantId: args.restaurantId,
    kind: "pre_restore",
    createdById: args.actorId ?? null,
  });

  const result = await db.$transaction(
    (tx) => restoreInTransaction(tx, args.restaurantId, compatibleData),
    RESTORE_TX_OPTIONS,
  );
  return { ...result, preRestoreBackupId: pre.id };
}

async function restoreInTransaction(
  tx: Client,
  restaurantId: string,
  data: SnapshotData,
): Promise<Omit<RestoreResult, "preRestoreBackupId">> {
  // Una restauración por comercio a la vez; el 947 sólo separa este lock de
  // los otros advisory locks del proyecto (731 stock, 733 facturas, 917 bonos).
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${restaurantId}), 947)`;

  // Recheck under the same lock used by credit-note creation, closing the
  // gap between pre-restore backup and destructive writes.
  if (await tx.creditNote.count({ where: { restaurantId } })) throw new BackupError("backup_fiscal_history_protected");
  if (await tx.supportDocument.count({ where: { restaurantId } })) throw new BackupError("backup_fiscal_history_protected");

  // Bypass de los triggers de negocio sólo dentro de esta transacción.
  await tx.$executeRaw`SET LOCAL app.restoring = '1'`;
  // The sync trigger only bypasses writes from restores that explicitly
  // reload the canonical table; older binaries cannot silently lose aliases.
  await tx.$executeRaw`SET LOCAL app.ingredient_barcodes_restore = '1'`;

  const models = new Map(tenantModels().map((m) => [m.name, m]));
  const order = topologicalOrder();
  const live = await protectRappi(tx, restaurantId, data.tables);

  for (const name of order.delete) {
    const model = models.get(name)!;
    const where = ownerWhere(model, restaurantId);
    const keep = live?.keep.get(name);
    await delegate(tx, model).deleteMany({ where: keep ? { AND: [where, { NOT: keep }] } : where });
  }

  const restored: Record<string, number> = {};
  const pruned: Record<string, number> = {};
  const dropped = new Map<string, Set<unknown>>();
  const aliasSuppliers = new Set(data.tables.Supplier.filter((row) => row.restaurantId === restaurantId).map((row) => row.id));
  const aliasIngredients = new Set(data.tables.Ingredient.filter((row) => row.restaurantId === restaurantId).map((row) => row.id));
  const snapshotCutoff = typeof data.restaurant.businessDayCutoffHour === "number"
    ? data.restaurant.businessDayCutoffHour : 0;
  for (const name of order.insert) {
    const model = models.get(name)!;
    const raw = data.tables[name].map((row) => {
      const restored = deserializeRow(model.fields, row);
      // Restaurant is restored after its tables. Fill old snapshots here so
      // the INSERT trigger cannot use the live restaurant's different cutoff.
      // An existing date remains authoritative even if the policy changed.
      if (name === "Shift" && restored.businessDate == null && restored.openedAt instanceof Date) {
        return {
          ...restored,
          businessDate: new Date(`${bogotaBusinessDateIso(restored.openedAt, snapshotCutoff)}T00:00:00.000Z`),
        };
      }
      return restored;
    });
    // A learned name cannot point to a parent outside this restaurant's
    // snapshot, even if that foreign ID happens to exist in the live DB.
    const scoped = name === "SupplierInvoiceAlias"
      ? raw.filter((row) => aliasSuppliers.has(row.supplierId) && aliasIngredients.has(row.ingredientId))
      : name === "IngredientBarcode"
        ? raw.filter((row) => row.restaurantId === restaurantId && aliasIngredients.has(row.ingredientId))
        : raw;
    const rows = orderSelfReferencing(model, await sanitizeForeignKeys(tx, model, scoped, models, dropped));
    if (raw.length !== rows.length) pruned[name] = raw.length - rows.length;
    await insertRows(tx, model, rows);
    restored[name] = rows.length;
  }

  await live?.relink();
  await updateRestaurantRow(tx, restaurantId, data.restaurant);
  return { restored, pruned };
}

/**
 * Referencias que ya no resuelven:
 *   - hacia un modelo respaldado: sólo puede fallar si esa fila padre se
 *     descartó en este mismo restore (`dropped`);
 *   - hacia un modelo fuera del respaldo (User, Group, …): se consulta la
 *     base, porque esas filas no se tocan y pueden haber desaparecido.
 * Nulable → null; obligatoria → se omite la fila (y se anota para que sus
 * hijos hagan lo mismo).
 */
async function sanitizeForeignKeys(
  tx: Client,
  model: TenantModel,
  rows: SnapshotRow[],
  models: Map<string, TenantModel>,
  dropped: Map<string, Set<unknown>>,
): Promise<SnapshotRow[]> {
  const droppedHere = new Set<unknown>();
  let survivors = rows;
  for (const fk of model.foreignKeys) {
    if (fk.target === RESTAURANT_MODEL || fk.target === model.name) continue;
    const missing = models.has(fk.target)
      ? (dropped.get(fk.target) ?? new Set<unknown>())
      : await missingOutsideIds(tx, fk, survivors);
    if (!missing.size) continue;
    survivors = survivors.flatMap((row) => {
      const value = row[fk.field];
      if (value == null || !missing.has(value)) return [row];
      if (fk.required) {
        droppedHere.add(row[model.idField]);
        return [];
      }
      return [{ ...row, [fk.field]: null }];
    });
  }
  // Auto-referencias (Category.parentId, Expense.templateId): el padre tiene
  // que estar entre las supervivientes. Iterar: descartar uno puede dejar
  // huérfano a otro.
  for (const fk of model.foreignKeys.filter((k) => k.target === model.name)) {
    let changed = true;
    while (changed) {
      changed = false;
      const ids = new Set(survivors.map((r) => r[model.idField]));
      survivors = survivors.flatMap((row) => {
        const value = row[fk.field];
        if (value == null || ids.has(value)) return [row];
        if (fk.required) {
          droppedHere.add(row[model.idField]);
          changed = true;
          return [];
        }
        return [{ ...row, [fk.field]: null }];
      });
    }
  }
  if (droppedHere.size) dropped.set(model.name, droppedHere);
  return survivors;
}

async function missingOutsideIds(tx: Client, fk: ForeignKey, rows: SnapshotRow[]): Promise<Set<unknown>> {
  const ids = [...new Set(rows.map((r) => r[fk.field]).filter((v) => v != null))];
  if (!ids.length) return new Set();
  const target = delegate(tx, { delegate: delegateName(fk.target) });
  const found = new Set<unknown>();
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    const chunk = ids.slice(i, i + IN_CHUNK);
    const existing = await target.findMany({
      where: { [fk.targetField]: { in: chunk } },
      select: { [fk.targetField]: true },
    });
    for (const row of existing) found.add(row[fk.targetField]);
  }
  return new Set(ids.filter((id) => !found.has(id)));
}

/** Padres antes que hijos dentro de la misma tabla (auto-referencias). */
export function orderSelfReferencing(model: TenantModel, rows: SnapshotRow[]): SnapshotRow[] {
  const selfKeys = model.foreignKeys.filter((k) => k.target === model.name);
  if (!selfKeys.length) return rows;
  const byId = new Map(rows.map((r) => [r[model.idField], r]));
  const placed = new Set<unknown>();
  const visiting = new Set<unknown>();
  const out: SnapshotRow[] = [];
  const visit = (row: SnapshotRow) => {
    const id = row[model.idField];
    if (placed.has(id) || visiting.has(id)) return;
    visiting.add(id);
    for (const fk of selfKeys) {
      const parent = byId.get(row[fk.field]);
      if (parent) visit(parent);
    }
    visiting.delete(id);
    placed.add(id);
    out.push(row);
  };
  for (const row of rows) visit(row);
  return out;
}

async function insertRows(tx: Client, model: TenantModel, rows: SnapshotRow[]): Promise<void> {
  if (!rows.length) return;
  const chunk = Math.max(1, Math.min(1000, Math.floor(MAX_PARAMS_PER_INSERT / Math.max(1, model.fields.length))));
  for (let i = 0; i < rows.length; i += chunk) {
    await delegate(tx, model).createMany({ data: rows.slice(i, i + chunk), skipDuplicates: false });
  }
}

async function updateRestaurantRow(tx: Client, restaurantId: string, snapshot: SnapshotRow): Promise<void> {
  const current = await tx.restaurant.findUniqueOrThrow({
    where: { id: restaurantId },
    select: { invoiceNextNumber: true, expenseNextNumber: true },
  });
  const row = deserializeRow(restaurantFields(), snapshot);
  const patch: SnapshotRow = {};
  for (const [column, value] of Object.entries(row)) {
    if (!RESTAURANT_SKIPPED_COLUMNS.has(column)) patch[column] = value;
  }
  for (const column of RESTAURANT_MONOTONIC_COLUMNS) {
    patch[column] = Math.max(current[column] ?? 1, Number(row[column] ?? 0) || 0);
  }
  await tx.restaurant.update({
    where: { id: restaurantId },
    data: patch as Prisma.RestaurantUncheckedUpdateInput,
  });
}
