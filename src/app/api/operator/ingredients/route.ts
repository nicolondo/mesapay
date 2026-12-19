import { secureApi } from "@/lib/secureApi";
import { barcodeTakenResponse } from "@/lib/erp/barcodeOwner";
import { NextResponse } from "next/server";
import { z } from "zod";
import { ingredientTaxRow } from "@/lib/erp/ingredientTax";
import { parseIngredientTaxInput } from "@/lib/erp/ingredientTaxInput";
import { purchaseTaxRates } from "@/lib/erp/purchaseTax";
import { Prisma, type Ingredient } from "@prisma/client";
import { db } from "@/lib/db";
import { getErpContext, isDenied } from "@/lib/erp/access";
import { BARCODE_MAX_LENGTH, normalizeBarcode } from "@/lib/erp/barcode";
import { recordAuditEvent } from "@/lib/auditLog";
import { EMPTY_INGREDIENT_COST_VIEW, loadIngredientCostViews } from "@/lib/erp/recipeData";
import {
  ingredientCreationGuard,
  MAX_ACKNOWLEDGED,
  SimilarIngredientError,
} from "@/lib/erp/ingredientCreationGuard";
import type { ModuleSlug } from "@/lib/modules";

export const dynamic = "force-dynamic";

// El catálogo de insumos es la base de los tres módulos del track A:
// basta con tener UNO activo para gestionarlo.
const GATE: ModuleSlug[] = ["inventory", "purchasing", "recipes"];

class NameTakenRace extends Error {}

const createSchema = z.object({
  trackInventory: z.boolean().default(true),
  name: z.string().trim().min(1).max(120),
  category: z.string().trim().max(60).nullable().optional(),
  measureKind: z.enum(["mass", "volume", "count"]),
  sku: z.string().trim().max(60).nullable().optional(),
  // Código de barras: llega crudo del lector (puede traer Enter/espacios)
  // y se normaliza acá, nunca en el cliente — así el mismo empaque guarda
  // el mismo string venga del formulario o de una importación futura.
  barcode: z.string().max(BARCODE_MAX_LENGTH).nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
  referencePriceCents: z.number().int().min(0).max(2_000_000_000).nullable().optional(),
  // Impuesto de COMPRA por defecto. null = sin definir (manda el historial).
  // Rango y combinación los valida `parseIngredientTaxInput` con las tarifas
  // del país del comercio, igual que el PATCH y el lote.
  purchaseTaxIvaPct: z.number().nullable().optional(),
  purchaseTaxInc: z.boolean().optional(),
  // «Crear de todos modos»: insumos parecidos que la persona vio y confirmó
  // como distintos. Sin esto, uno parecido fuerte responde 409 similar_exists.
  similarConfirmed: z.array(z.string().min(1).max(64)).max(MAX_ACKNOWLEDGED).optional(),
});

async function GETHandler() {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const [ingredients, costViews] = await Promise.all([db.ingredient.findMany({
    where: { restaurantId: ctx.restaurantId },
    orderBy: [{ active: "desc" }, { name: "asc" }],
    omit: { mergeHistory: true },
    include: {
      _count: { select: { supplierItems: true } },
      barcodes: { where: { restaurantId: ctx.restaurantId }, select: { barcode: true }, orderBy: { barcode: "asc" } },
    },
  }), loadIngredientCostViews(ctx.restaurantId)]);
  return NextResponse.json({ ingredients: ingredients.map((ingredient) => ({
    ...ingredient, ...(costViews.get(ingredient.id) ?? EMPTY_INGREDIENT_COST_VIEW),
  })) });
}

async function POSTHandler(req: Request) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  const b = parsed.data;
  const tax = parseIngredientTaxInput(b, purchaseTaxRates(ctx.country));
  if (!tax.ok) {
    return NextResponse.json({ error: tax.error }, { status: 400 });
  }
  const taxRow = tax.row;
  // Unicidad con error legible antes del constraint (la UI muestra
  // name_taken traducido).
  const dup = await db.ingredient.findUnique({
    where: {
      restaurantId_name: { restaurantId: ctx.restaurantId, name: b.name },
    },
    select: { id: true, name: true, active: true, trackInventory: true },
  });
  if (dup) {
    // Con el insumo que ya existe: el alta desde el conteo lo ofrece (y, si
    // está archivado, ofrece restaurarlo) en vez de dejar un callejón.
    return NextResponse.json({ error: "name_taken", existing: dup }, { status: 409 });
  }
  // Mismo trato para el código de barras: error legible antes de que
  // reviente el índice único (dos insumos con el mismo código harían
  // ambiguo el escaneo en el conteo).
  const barcode = normalizeBarcode(b.barcode);
  if (barcode) {
    const dupCode = await db.ingredientBarcode.findUnique({
      where: {
        restaurantId_barcode: { restaurantId: ctx.restaurantId, barcode },
      },
      select: { ingredientId: true },
    });
    if (dupCode) return barcodeTakenResponse(ctx.restaurantId, barcode);
  }
  let ingredient: Omit<Ingredient, "mergeHistory">;
  try {
    // Bajo el candado del catálogo: el nombre exacto y los parecidos se
    // vuelven a revisar contra lo que hay AHORA (otra pestaña, otra factura).
    ingredient = await db.$transaction(async (tx) => {
      const guard = await ingredientCreationGuard(tx, ctx.restaurantId);
      // Otra pestaña lo creó con el mismo nombre mientras tanto.
      if (guard.catalog.some((item) => item.name === b.name)) throw new NameTakenRace();
      const candidates = guard.unconfirmed([b.name], b.similarConfirmed ?? []);
      if (candidates.length) throw new SimilarIngredientError([{ index: 0, candidates }]);
      return tx.ingredient.create({
        omit: { mergeHistory: true },
        data: {
          restaurantId: ctx.restaurantId,
          name: b.name,
          trackInventory: b.trackInventory,
          category: b.category || null,
          measureKind: b.measureKind,
          sku: b.sku || null,
          barcode,
          notes: b.notes || null,
          referencePriceCents: b.referencePriceCents ?? null,
          // Las dos columnas van juntas: sin tarifa definida, el consumo no
          // significa nada (y el CHECK de la base lo exige).
          ...(taxRow ?? ingredientTaxRow(null)),
        },
      });
    });
  } catch (error) {
    if (error instanceof SimilarIngredientError) {
      return NextResponse.json({ error: "similar_exists", candidates: error.items[0]?.candidates ?? [] }, { status: 409 });
    }
    if (error instanceof NameTakenRace) {
      const dup = await db.ingredient.findUnique({
        where: { restaurantId_name: { restaurantId: ctx.restaurantId, name: b.name } },
        select: { id: true, name: true, active: true, trackInventory: true },
      });
      if (dup) return NextResponse.json({ error: "name_taken", existing: dup }, { status: 409 });
    }
    if (barcode && error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const target = error.meta?.target;
      const barcodeTarget = Array.isArray(target) ? target.includes("barcode") : typeof target === "string" && target.includes("barcode");
      // Trigger failures may omit the target. Query after the failed write has
      // rolled back so a concurrent additional code still produces a clear error.
      const conflictingCode = target == null && await db.ingredientBarcode.findUnique({
        where: { restaurantId_barcode: { restaurantId: ctx.restaurantId, barcode } },
        select: { ingredientId: true },
      });
      if (barcodeTarget || conflictingCode) return barcodeTakenResponse(ctx.restaurantId, barcode);
    }
    throw error;
  }
  if (ingredient.referencePriceCents != null) {
    await recordAuditEvent({
      kind: "ingredient.reference_price.update",
      restaurantId: ctx.restaurantId,
      target: { type: "ingredient", id: ingredient.id },
      summary: ingredient.name,
      diff: {
        before: { referencePriceCents: null, measureKind: ingredient.measureKind },
        after: { referencePriceCents: ingredient.referencePriceCents, measureKind: ingredient.measureKind },
      },
    });
  }
  // Mismo rastro que el lote: quién le puso impuesto de compra a un insumo
  // y desde qué estado. Al crear, el «antes» es siempre «sin definir».
  if (ingredient.purchaseTaxIvaPct != null) {
    await recordAuditEvent({
      kind: "ingredient.purchase_tax.update",
      restaurantId: ctx.restaurantId,
      target: { type: "ingredient", id: ingredient.id },
      summary: ingredient.name,
      diff: {
        before: { purchaseTaxIvaPct: null, purchaseTaxInc: false },
        after: { purchaseTaxIvaPct: ingredient.purchaseTaxIvaPct, purchaseTaxInc: ingredient.purchaseTaxInc },
      },
    });
  }
  const costViews = await loadIngredientCostViews(ctx.restaurantId);
  return NextResponse.json({ ingredient: {
    ...ingredient, ...(costViews.get(ingredient.id) ?? EMPTY_INGREDIENT_COST_VIEW),
  } }, { status: 201 });
}

export const GET = secureApi(GETHandler);

export const POST = secureApi(POSTHandler);
