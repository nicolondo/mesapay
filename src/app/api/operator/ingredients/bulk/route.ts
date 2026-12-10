import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { getErpContext, isDenied } from "@/lib/erp/access";
import { lockStock } from "@/lib/orderLock";
import { recordAuditEvent } from "@/lib/auditLog";
import { Prisma } from "@prisma/client";
import { ingredientTaxRow } from "@/lib/erp/ingredientTax";
import { parseIngredientTaxInput } from "@/lib/erp/ingredientTaxInput";
import { purchaseTaxRates } from "@/lib/erp/purchaseTax";
import { auth } from "@/auth";
import type { ModuleSlug } from "@/lib/modules";

export const dynamic = "force-dynamic";

const GATE: ModuleSlug[] = ["inventory", "purchasing", "recipes"];

const bodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("category"),
    ids: z.array(z.string().min(1)).min(1).max(1000),
    // null / "" = quitar categoría.
    category: z.string().trim().max(60).nullable(),
  }),
  z.object({
    action: z.literal("measureKind"),
    ids: z.array(z.string().min(1)).min(1).max(1000),
    measureKind: z.enum(["mass", "volume", "count"]),
  }),
  // Impuesto de COMPRA por defecto: con qué impuesto nace la línea al agregar
  // el insumo a una orden. `purchaseTaxIvaPct` null = QUITARLO (vuelve a
  // mandar el historial de la última compra); 0 = «sin impuesto» a propósito.
  // La tarifa es obligatoria aunque sea null: pedir solo el consumo dejaría
  // la fila contradictoria (y el CHECK de la base la rechaza).
  z.object({
    action: z.literal("tax"),
    ids: z.array(z.string().min(1)).min(1).max(1000),
    // El rango y la combinación los valida `parseIngredientTaxInput` con las
    // tarifas del país; acá solo se exige que el campo venga.
    purchaseTaxIvaPct: z.number().nullable(),
    purchaseTaxInc: z.boolean().optional(),
  }),
  // Archivar / recuperar varios. Mismas reglas que el botón de la fila: el
  // archivado es reversible y no borra existencias ni historial.
  z.object({
    action: z.literal("active"),
    ids: z.array(z.string().min(1)).min(1).max(1000),
    active: z.boolean(),
  }),
  // Renombrar una categoría: afecta a TODOS los insumos de `from` (no depende
  // de la selección). Es gestión de categorías, no acción por-fila.
  z.object({
    action: z.literal("renameCategory"),
    from: z.string().trim().min(1).max(60),
    to: z.string().trim().min(1).max(60),
  }),
]);

/**
 * Acciones masivas sobre insumos (misma sección Insumos): cambiar categoría,
 * cambiar la dimensión de medida, fijar el impuesto de compra por defecto o
 * archivar/recuperar varios a la vez.
 *
 * La dimensión NO se cambia en insumos con referencias que reinterpretarían
 * cantidades (proveedores, movimientos o saldo) — mismo criterio que el PATCH
 * individual (measure_locked). Esos se OMITEN y se reportan (skipped).
 */
async function POSTHandler(req: Request) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  const b = parsed.data;

  // Renombrar categoría: opera sobre TODOS los insumos de `from` del comercio,
  // no sobre una selección. Si `to` == `from`, no hay nada que hacer.
  if (b.action === "renameCategory") {
    const from = b.from.trim();
    const to = b.to.trim();
    const affected = await db.ingredient.findMany({
      where: { restaurantId: ctx.restaurantId, category: from },
      select: { id: true },
    });
    const changedIds = affected.map((a) => a.id);
    if (changedIds.length > 0 && to !== from) {
      await db.ingredient.updateMany({
        where: { restaurantId: ctx.restaurantId, category: from },
        data: { category: to },
      });
    }
    return NextResponse.json({
      updated: to !== from ? changedIds.length : 0,
      skipped: 0,
      changedIds,
      to,
    });
  }

  // Solo insumos del comercio (evita tocar filas de otro restaurante si el
  // cliente manda ids ajenos).
  // Ids únicos: repetir uno en la selección no lo cuenta dos veces.
  const requestedIds = [...new Set(b.ids)];
  const owned = await db.ingredient.findMany({
    where: { id: { in: requestedIds }, restaurantId: ctx.restaurantId },
    select: { id: true, _count: { select: { supplierItems: true } } },
  });
  if (owned.length === 0) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  if (b.action === "category") {
    const category = b.category?.trim() || null;
    const changedIds = owned.map((o) => o.id);
    await db.ingredient.updateMany({
      where: { id: { in: changedIds }, restaurantId: ctx.restaurantId },
      data: { category },
    });
    return NextResponse.json({ updated: changedIds.length, skipped: 0, changedIds });
  }

  // Impuesto de compra por defecto.
  //
  // Todo bajo UNA transacción: leer el estado anterior, escribir y auditar.
  // Con la lectura fuera, dos peticiones a la vez guardaban auditorías que
  // decían las dos «venía de NULL» — una transición que nunca ocurrió.
  if (b.action === "tax") {
    const parsed = parseIngredientTaxInput(b, purchaseTaxRates(ctx.country));
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    // `row` no puede ser null acá: el esquema exige `purchaseTaxIvaPct`.
    const next = parsed.row ?? ingredientTaxRow(null);
    // El actor se resuelve UNA vez, fuera de la transacción (lee la sesión).
    const actor = await resolveActor(ctx);
    const result = await db.$transaction(async (tx) => {
      // Estado anterior CON BLOQUEO DE FILA y en orden estable: dos
      // peticiones a la vez se serializan y la segunda ve lo que escribió la
      // primera, en vez de que las dos lean el mismo «antes». El ORDER BY
      // evita que se bloqueen entre sí en sentidos opuestos.
      const current = await tx.$queryRaw<
        { id: string; name: string; purchaseTaxIvaPct: number | null; purchaseTaxInc: boolean }[]
      >(Prisma.sql`
        SELECT id, name, "purchaseTaxIvaPct", "purchaseTaxInc"
          FROM "Ingredient"
         WHERE "restaurantId" = ${ctx.restaurantId}
           AND id IN (${Prisma.join(requestedIds)})
         ORDER BY id
           FOR UPDATE
      `);
      const changed = current.filter(
        (item) => item.purchaseTaxIvaPct !== next.purchaseTaxIvaPct || item.purchaseTaxInc !== next.purchaseTaxInc,
      );
      if (changed.length > 0) {
        await tx.ingredient.updateMany({
          where: { id: { in: changed.map((item) => item.id) }, restaurantId: ctx.restaurantId },
          data: next,
        });
      }
      // La auditoría va con el MISMO cliente transaccional: o se guardan el
      // dato y su rastro, o no se guarda ninguno de los dos.
      for (const item of changed) {
        await recordAuditEvent({
          kind: "ingredient.purchase_tax.update",
          restaurantId: ctx.restaurantId,
          actor,
          target: { type: "ingredient", id: item.id },
          summary: item.name,
          diff: {
            before: { purchaseTaxIvaPct: item.purchaseTaxIvaPct, purchaseTaxInc: item.purchaseTaxInc },
            after: next,
          },
        }, tx);
      }
      return { owned: current.length, changedIds: changed.map((i) => i.id) };
    });
    return NextResponse.json(bulkCounts(requestedIds, result.owned, result.changedIds));
  }

  // Archivar / recuperar. Igual que el botón de la fila: bajo el MISMO cierre
  // de inventario del comercio (`lockStock`), para que no se cuele entre una
  // lectura y una escritura de existencias; el archivado es reversible y no
  // borra saldo ni historial.
  if (b.action === "active") {
    const result = await db.$transaction(async (tx) => {
      await lockStock(tx, ctx.restaurantId);
      const owned = await tx.ingredient.findMany({
        where: { id: { in: requestedIds }, restaurantId: ctx.restaurantId },
        select: { id: true, active: true },
      });
      const pending = owned.filter((item) => item.active !== b.active).map((item) => item.id);
      // Los cambios se cuentan sobre las filas REALMENTE actualizadas.
      const updated = pending.length === 0 ? { count: 0 } : await tx.ingredient.updateMany({
        where: { id: { in: pending }, restaurantId: ctx.restaurantId, active: !b.active },
        data: { active: b.active },
      });
      return { owned: owned.length, changedIds: updated.count === pending.length ? pending : pending.slice(0, updated.count) };
    });
    return NextResponse.json(bulkCounts(requestedIds, result.owned, result.changedIds));
  }

  // Changing units cannot reinterpret supplier presentations, stock or its
  // historical movements. A request for the existing dimension is a safe no-op.
  const result = await db.$transaction(async (tx) => {
    // Price and dimension edits must see the same current units. An individual
    // PATCH can otherwise save a kg price after a bulk edit changed the item to L.
    await lockStock(tx, ctx.restaurantId);
    const latest = await tx.ingredient.findMany({
      where: { id: { in: b.ids }, restaurantId: ctx.restaurantId },
      select: {
        id: true, name: true, measureKind: true, referencePriceCents: true,
        stockLevel: { select: { qtyBase: true, totalValueCents: true } },
        _count: { select: { supplierItems: true, stockMovements: true } },
      },
    });
    const eligible = latest.filter((item) => item.measureKind === b.measureKind || (
      item._count.supplierItems === 0 && item._count.stockMovements === 0 &&
      (!item.stockLevel || (item.stockLevel.qtyBase === 0 && item.stockLevel.totalValueCents === 0))
    ));
    const dimensionChanged = eligible.filter((item) => item.measureKind !== b.measureKind);
    if (dimensionChanged.length > 0) {
      await tx.ingredient.updateMany({
        where: { id: { in: dimensionChanged.map((item) => item.id) }, restaurantId: ctx.restaurantId },
        data: { measureKind: b.measureKind, referencePriceCents: null },
      });
    }
    return { changedIds: eligible.map((item) => item.id), skipped: latest.length - eligible.length, dimensionChanged };
  });
  await Promise.all(result.dimensionChanged.filter((item) => item.referencePriceCents != null).map((item) => recordAuditEvent({
    kind: "ingredient.reference_price.update",
    restaurantId: ctx.restaurantId,
    target: { type: "ingredient", id: item.id },
    summary: item.name,
    diff: {
      before: { referencePriceCents: item.referencePriceCents, measureKind: item.measureKind },
      after: { referencePriceCents: null, measureKind: b.measureKind },
    },
  })));
  return NextResponse.json({ updated: result.changedIds.length, skipped: result.skipped, changedIds: result.changedIds });
}

/**
 * Qué pasó con la petición, sin delatar comercios ajenos:
 *  · `requested`  ids únicos pedidos;
 *  · `updated`    los que de verdad cambiaron;
 *  · `unchanged`  propios que ya estaban así;
 *  · `skipped`    ids que no son de este comercio o no existen (no se
 *                 distingue uno de otro a propósito).
 */
function bulkCounts(requestedIds: string[], ownedCount: number, changedIds: string[]) {
  return {
    requested: requestedIds.length,
    updated: changedIds.length,
    unchanged: ownedCount - changedIds.length,
    skipped: requestedIds.length - ownedCount,
    changedIds,
  };
}

/** El actor de la auditoría, resuelto UNA vez por petición. */
async function resolveActor(ctx: { userId: string | null }) {
  const session = await auth();
  return {
    userId: ctx.userId ?? session?.user?.id ?? null,
    email: session?.user?.email ?? "",
    role: session?.user?.role ?? "system",
  };
}

export const POST = secureApi(POSTHandler);
