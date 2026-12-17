import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { getErpContext, isDenied } from "@/lib/erp/access";
import { applyStockMovement, StockError } from "@/lib/erp/stock";
import {
  ingredientCreationGuard,
  MAX_ACKNOWLEDGED,
  SimilarIngredientError,
} from "@/lib/erp/ingredientCreationGuard";
import type { ModuleSlug } from "@/lib/modules";
import { similarNewEntries, type SimilarNewPair } from "@/lib/erp/ingredientCandidates";

/** Dos filas nuevas del archivo parecen el mismo insumo. */
class SimilarRowsError extends Error {
  constructor(public readonly pairs: SimilarNewPair[]) {
    super("similar_rows");
  }
}

export const dynamic = "force-dynamic";
export const maxDuration = 120; // catálogos grandes → muchas filas en la tx

const GATE: ModuleSlug[] = ["inventory"];

const lineSchema = z.object({
  // null ⇒ insumo nuevo; si trae id, es un insumo existente emparejado.
  matchedIngredientId: z.string().min(1).nullable(),
  name: z.string().trim().min(1).max(120),
  measureKind: z.enum(["mass", "volume", "count"]),
  category: z.string().trim().max(60).nullable().optional(),
  // Ya en unidad base (el cliente convirtió con toBaseQty). 0 = no sembrar.
  qtyBase: z.number().int().min(0).max(2_000_000_000),
  // Valor de la existencia inicial (cantidad × costo), en centavos.
  totalCostCents: z.number().int().min(0).max(2_000_000_000),
  // «Crear de todos modos»: insumos parecidos confirmados como distintos.
  similarConfirmed: z.array(z.string().min(1).max(64)).max(MAX_ACKNOWLEDGED).optional(),
  // Otras filas NUEVAS del archivo (índice en `rows`) confirmadas como
  // insumos distintos de esta; sin eso, dos filas nuevas parecidas entre sí
  // («Limon tahiti» y «Limon taiti», o el mismo nombre con otra medida)
  // responden 409 similar_rows.
  distinctFromRows: z.array(z.number().int().min(0).max(1000)).max(MAX_ACKNOWLEDGED).optional(),
});

const bodySchema = z.object({
  rows: z.array(lineSchema).min(1).max(1000),
  // Sembrar existencias también en los insumos que YA existen (emparejados).
  updateExisting: z.boolean().optional().default(false),
});

/**
 * Confirma la importación: crea los insumos nuevos y siembra el
 * inventario inicial VALORADO (adjust_in con costo) — todo en una sola
 * transacción. Los que ya existen no se re-crean; solo se les siembra
 * stock si `updateExisting`.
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
  const { rows, updateExisting } = parsed.data;
  const session = await auth();
  const createdById = session?.user?.id ?? null;

  try {
    const result = await db.$transaction(
      async (tx) => {
        let created = 0;
        let seeded = 0;
        // Barrera de parecidos para las filas nuevas, bajo el candado del
        // catálogo: se rechaza la importación entera con las filas en duda.
        const guard = rows.some((r) => !r.matchedIngredientId)
          ? await ingredientCreationGuard(tx, ctx.restaurantId)
          : null;
        if (guard) {
          const blocked = rows.flatMap((r, index) => {
            if (r.matchedIngredientId || guard.catalog.some((item) => item.name === r.name)) return [];
            const candidates = guard.unconfirmed([r.name], r.similarConfirmed ?? []);
            return candidates.length ? [{ index, candidates }] : [];
          });
          if (blocked.length) throw new SimilarIngredientError(blocked);
          // Después, las filas nuevas entre sí (primero se resuelven los
          // parecidos al catálogo: «Usar el existente» deshace muchos pares).
          const pairs = similarNewEntries(rows.map((r) => (r.matchedIngredientId
            ? null
            : { name: r.name, measureKind: r.measureKind, distinctFrom: r.distinctFromRows ?? [] })));
          if (pairs.length) throw new SimilarRowsError(pairs);
        }
        for (const r of rows) {
          const isNew = !r.matchedIngredientId;
          let ingredientId = r.matchedIngredientId;

          if (isNew) {
            // Dedup exacto por (restaurantId, name) — evita chocar con el
            // @@unique si el nombre ya existe o se repite en el archivo —, y
            // por núcleo con lo creado en esta misma importación.
            const existing = await tx.ingredient.findUnique({
              where: {
                restaurantId_name: { restaurantId: ctx.restaurantId, name: r.name },
              },
              select: { id: true },
            });
            const sameFile = existing ? null : guard?.sameAsCreated(r.name, r.measureKind) ?? null;
            if (existing || sameFile) {
              ingredientId = existing?.id ?? sameFile;
            } else {
              const ing = await tx.ingredient.create({
                data: {
                  restaurantId: ctx.restaurantId,
                  name: r.name,
                  measureKind: r.measureKind,
                  category: r.category || null,
                },
                select: { id: true },
              });
              ingredientId = ing.id;
              guard?.remember({ id: ing.id, name: r.name, measureKind: r.measureKind });
              created++;
            }
          } else {
            // Emparejado: validar pertenencia al comercio.
            const ing = await tx.ingredient.findUnique({
              where: { id: ingredientId! },
              select: { restaurantId: true },
            });
            if (ing?.restaurantId !== ctx.restaurantId) {
              throw new StockError("ingredient_not_found");
            }
          }

          // Sembrar existencia inicial valorada (adjust_in con costo).
          if (r.qtyBase > 0 && (isNew || updateExisting)) {
            const result = await applyStockMovement(
              tx,
              {
                restaurantId: ctx.restaurantId,
                ingredientId: ingredientId!,
                kind: "adjust_in",
                qtyBase: r.qtyBase,
                totalCostCents: r.totalCostCents,
                note: "Importación inicial",
                createdById,
              },
              { allowInactive: true, skipUntracked: true },
            );
            if (result) seeded++;
          }
        }
        return { created, seeded };
      },
      { timeout: 60_000 },
    );
    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    if (err instanceof SimilarIngredientError) {
      return NextResponse.json({ error: "similar_exists", rows: err.items }, { status: 409 });
    }
    if (err instanceof SimilarRowsError) {
      return NextResponse.json({ error: "similar_rows", rows: err.pairs }, { status: 409 });
    }
    if (err instanceof StockError) {
      return NextResponse.json({ error: err.code }, { status: 400 });
    }
    throw err;
  }
}

export const POST = secureApi(POSTHandler);
