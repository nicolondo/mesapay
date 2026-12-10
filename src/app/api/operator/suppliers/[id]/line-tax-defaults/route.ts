import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getErpContext, isDenied } from "@/lib/erp/access";
import { ingredientTax } from "@/lib/erp/ingredientTax";
import { lastPurchaseTaxByIngredient, lastPurchaseTaxBySupplier } from "@/lib/erp/ingredientPurchaseTaxHistory";
import { resolveLineTaxDefault } from "@/lib/erp/purchaseLineTaxDefault";
import { encodeLineTax } from "@/lib/erp/purchaseLineTax";
import type { ModuleSlug } from "@/lib/modules";

export const dynamic = "force-dynamic";

const GATE: ModuleSlug[] = ["purchasing"];

/**
 * Con qué impuesto nacería HOY la línea de cada insumo con ESTE proveedor —
 * solo lectura.
 *
 * Es la MISMA función que usa el servidor al guardar
 * (`resolveLineTaxDefault`), así que la pantalla muestra exactamente lo que
 * se va a persistir: «Nueva orden de compra» y la fila manual de una factura
 * lo piden una vez al elegir el proveedor y lo aplican a cada línea nueva.
 * Sin esto, cada pantalla adivinaba por su cuenta y daban respuestas
 * distintas para el mismo insumo.
 */
async function GETHandler(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const { id } = await params;
  const supplier = await db.supplier.findUnique({ where: { id }, select: { restaurantId: true } });
  if (!supplier || supplier.restaurantId !== ctx.restaurantId) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const ingredients = await db.ingredient.findMany({
    where: { restaurantId: ctx.restaurantId, active: true },
    select: { id: true, purchaseTaxIvaPct: true, purchaseTaxInc: true },
  });
  const ids = ingredients.map((i) => i.id);
  const [bySupplier, byAny] = await Promise.all([
    lastPurchaseTaxBySupplier(db, ctx.restaurantId, id, ids),
    lastPurchaseTaxByIngredient(db, ctx.restaurantId, ids),
  ]);
  // Solo viajan los insumos que de verdad tienen un impuesto por defecto:
  // los que nacerían sin impuesto no necesitan entrada.
  const defaults: Record<string, string> = {};
  for (const row of ingredients) {
    const resolved = resolveLineTaxDefault({
      ingredient: ingredientTax(row),
      supplier: bySupplier.get(row.id) ?? null,
      any: byAny.get(row.id) ?? null,
    });
    if (resolved.origin !== "none") defaults[row.id] = encodeLineTax(resolved.choice);
  }
  return NextResponse.json({ defaults });
}

export const GET = secureApi(GETHandler);
