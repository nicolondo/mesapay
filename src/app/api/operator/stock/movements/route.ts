import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { getErpContext, isDenied } from "@/lib/erp/access";
import { applyStockMovement, StockError } from "@/lib/erp/stock";
import { parseMovementQuery, readLedgerInSnapshot } from "@/lib/erp/movementLedger";
import type { ModuleSlug } from "@/lib/modules";

export const dynamic = "force-dynamic";

const GATE: ModuleSlug[] = ["inventory"];

const MOVEMENTS_PAGE_SIZE = 30;

// Kinds que la API acepta en A1 (sale_consumption/transfer/production
// llegan con A4/A5 desde sus propios flujos; count_adjust solo lo genera
// el cierre de conteo).
const MANUAL_KINDS = ["purchase_in", "adjust_in", "adjust_out", "waste"] as const;

const createSchema = z
  .object({
    ingredientId: z.string().min(1),
    kind: z.enum(MANUAL_KINDS),
    qtyBase: z.number().int().min(1).max(2_000_000_000),
    // Solo entradas de mercancía: costo total de lo que entra.
    totalCostCents: z.number().int().min(0).max(2_000_000_000).nullable().optional(),
    wasteReason: z
      .enum(["expired", "damaged", "kitchen_error", "spill", "other"])
      .nullable()
      .optional(),
    note: z.string().trim().max(500).nullable().optional(),
  })
  .refine((b) => b.kind !== "waste" || !!b.wasteReason, {
    message: "waste_reason_required",
  });

async function POSTHandler(req: Request) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const session = await auth();
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  const b = parsed.data;

  try {
    const result = await db.$transaction((tx) =>
      applyStockMovement(tx, {
        restaurantId: ctx.restaurantId,
        ingredientId: b.ingredientId,
        kind: b.kind,
        qtyBase: b.qtyBase,
        totalCostCents: b.kind === "purchase_in" ? (b.totalCostCents ?? null) : null,
        wasteReason: b.kind === "waste" ? b.wasteReason : null,
        note: b.note ?? null,
        createdById: session?.user?.id ?? null,
      }),
    );
    return NextResponse.json(
      { movement: result.movement, level: result.level },
      { status: 201 },
    );
  } catch (err) {
    if (err instanceof StockError) {
      const status = err.code === "ingredient_not_found" ? 404 : 400;
      return NextResponse.json({ error: err.code }, { status });
    }
    throw err;
  }
}

async function GETHandler(req: Request) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const parsed = parseMovementQuery(new URL(req.url).searchParams);
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  const { ingredientId, cursor, kind, ledger } = parsed.data;

  // Kardex de un insumo: cabecera, página y saldos en una sola foto. El
  // insumo tiene que ser de este comercio (si no, 404 y nada más: ni su
  // nombre ni sus movimientos).
  if (ledger && ingredientId) {
    const result = await readLedgerInSnapshot(db, { restaurantId: ctx.restaurantId, ingredientId, cursor, kind });
    if (result === null) return NextResponse.json({ error: "ingredient_not_found" }, { status: 404 });
    if (result === "invalid_cursor") return NextResponse.json({ error: "invalid" }, { status: 400 });
    return NextResponse.json(result);
  }

  // El cursor tiene que ser una fila de esta misma lista (comercio, insumo y
  // tipo): un id ajeno no sirve para sondear fechas de otro comercio.
  const where = {
    restaurantId: ctx.restaurantId,
    ...(ingredientId ? { ingredientId } : {}),
    ...(kind ? { kind } : {}),
  };
  if (cursor && !(await db.stockMovement.findFirst({ where: { ...where, id: cursor }, select: { id: true } }))) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }

  // Una fila de más dice si queda otra página (sin un «Cargar más» que
  // termine vacío); `id` desempata movimientos del mismo instante (un
  // consumo por venta escribe varios a la vez) para que el cursor no
  // repita ni salte filas.
  const page = await db.stockMovement.findMany({
    where,
    take: MOVEMENTS_PAGE_SIZE + 1,
    ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    include: {
      ingredient: { select: { id: true, name: true, measureKind: true } },
      createdBy: { select: { id: true, name: true } },
    },
  });
  const movements = page.slice(0, MOVEMENTS_PAGE_SIZE);
  const nextCursor =
    page.length > MOVEMENTS_PAGE_SIZE ? movements[movements.length - 1].id : undefined;
  return NextResponse.json({ movements, nextCursor });
}

export const POST = secureApi(POSTHandler);

export const GET = secureApi(GETHandler);
