import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { lockStock } from "@/lib/orderLock";
import { db } from "@/lib/db";
import { getErpContext, isDenied } from "@/lib/erp/access";
import type { ModuleSlug } from "@/lib/modules";

export const dynamic = "force-dynamic";

const GATE: ModuleSlug[] = ["purchasing"];

const patchSchema = z.object({
  presentationLabel: z.string().trim().min(1).max(80).optional(),
  contentQty: z.number().int().min(1).max(2_000_000_000).optional(),
  lastPriceCents: z.number().int().min(0).max(2_000_000_000).nullable().optional(),
  supplierSku: z.string().trim().max(60).nullable().optional(),
  preferred: z.boolean().optional(),
});

async function loadOwned(tx: Prisma.TransactionClient, id: string, restaurantId: string) {
  await lockStock(tx, restaurantId);
  const item = await tx.supplierIngredient.findUnique({
    where: { id },
    include: { supplier: { select: { restaurantId: true } } },
  });
  if (!item || item.supplier.restaurantId !== restaurantId) return null;
  return item;
}

async function PATCHHandler(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const { id } = await params;

  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  const b = parsed.data;

  const updated = await db.$transaction(async (tx) => {
    // A concurrent merge may have moved this listing or consolidated it.
    const item = await loadOwned(tx, id, ctx.restaurantId);
    if (!item) return null;
    if (b.preferred === true) {
      // Máx. 1 preferido por insumo.
      await tx.supplierIngredient.updateMany({
        where: { ingredientId: item.ingredientId, preferred: true },
        data: { preferred: false },
      });
    }
    // A2 (spec D4): cambio manual de precio → historial. Las recepciones
    // de OC appendean lo suyo con source "reception".
    if (
      b.lastPriceCents !== undefined &&
      b.lastPriceCents !== null &&
      b.lastPriceCents !== item.lastPriceCents
    ) {
      await tx.supplierPriceHistory.create({
        data: {
          supplierItemId: id,
          priceCents: b.lastPriceCents,
          source: "manual",
        },
      });
    }
    return tx.supplierIngredient.update({
      where: { id },
      data: {
        ...(b.presentationLabel !== undefined
          ? { presentationLabel: b.presentationLabel }
          : {}),
        ...(b.contentQty !== undefined ? { contentQty: b.contentQty } : {}),
        ...(b.lastPriceCents !== undefined
          ? { lastPriceCents: b.lastPriceCents }
          : {}),
        ...(b.supplierSku !== undefined
          ? { supplierSku: b.supplierSku || null }
          : {}),
        ...(b.preferred !== undefined ? { preferred: b.preferred } : {}),
      },
      include: {
        ingredient: {
          select: { id: true, name: true, measureKind: true, active: true },
        },
      },
    });
  });

  if (!updated) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json({ item: updated });
}

/** DELETE físico: una fila de lista de precios no tiene historia propia en
 *  A0 (el historial de precios nace en A2 con las recepciones de OC). */
async function DELETEHandler(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const { id } = await params;

  const removed = await db.$transaction(async (tx) => {
    if (!(await loadOwned(tx, id, ctx.restaurantId))) return null;
    return tx.supplierIngredient.delete({ where: { id } });
  });
  if (!removed) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json({ ok: true });
}

export const PATCH = secureApi(PATCHHandler);

export const DELETE = secureApi(DELETEHandler);
