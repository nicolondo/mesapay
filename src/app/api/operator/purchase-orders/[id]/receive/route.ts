import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { getErpContext, isDenied } from "@/lib/erp/access";
import {
  receivePurchaseOrder,
  retentionLinesSchema,
  PurchasingError,
} from "@/lib/erp/purchasing";
import { StockError } from "@/lib/erp/stock";
import type { ModuleSlug } from "@/lib/modules";

export const dynamic = "force-dynamic";

const GATE: ModuleSlug[] = ["purchasing"];

const cents = z.number().int().min(0).max(2_000_000_000);

const schema = z.object({
  lines: z
    .array(
      z.object({
        itemId: z.string().min(1),
        qtyBase: z.number().int().min(1).max(2_000_000_000),
        costCents: cents,
        // Impuesto según la factura, si cambia el de la orden (solo en una
        // línea sin nada recibido): tarifa de IVA y consumo de esta entrega.
        taxPct: z.number().int().min(0).max(100).nullish(),
        incCents: cents.nullish(),
      }),
    )
    .min(1)
    .max(200),
  // Retenciones que el comercio practica sobre la factura de esta entrega.
  retentionLines: retentionLinesSchema,
  retefuenteCents: cents.optional(),
  reteIvaCents: cents.optional(),
  reteIcaCents: cents.optional(),
});

/** POST /api/operator/purchase-orders/[id]/receive — recepción total o
 *  parcial. Genera purchase_in en el libro, actualiza costos y precios del
 *  proveedor, y recalcula el estado (spec D3/D4). Con la factura de la
 *  entrega: impuesto por línea (IVA y/o consumo) y retenciones. */
async function POSTHandler(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const session = await auth();
  const { id } = await params;
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }

  // Ajuste del comercio: ¿inventario al neto (IVA descontable) o al bruto?
  const rest = await db.restaurant.findUnique({
    where: { id: ctx.restaurantId },
    select: { purchaseIvaDeductible: true },
  });

  try {
    const result = await db.$transaction(
      (tx) =>
        receivePurchaseOrder(tx, {
          restaurantId: ctx.restaurantId,
          purchaseOrderId: id,
          lines: parsed.data.lines,
          ivaDeductible: rest?.purchaseIvaDeductible ?? false,
          retentionLines: parsed.data.retentionLines,
          retentions: {
            retefuenteCents: parsed.data.retefuenteCents ?? 0,
            reteIvaCents: parsed.data.reteIvaCents ?? 0,
            reteIcaCents: parsed.data.reteIcaCents ?? 0,
          },
          createdById: session?.user?.id ?? null,
        }),
      // Recepciones grandes (muchas líneas) — margen holgado.
      { timeout: 30_000 },
    );
    return NextResponse.json({
      ok: true,
      order: result.purchaseOrder,
      complete: result.complete,
    });
  } catch (err) {
    if (err instanceof PurchasingError) {
      const status =
        err.code === "po_not_found"
          ? 404
          : err.code === "wrong_status"
            ? 409
            : 400;
      return NextResponse.json({ error: err.code }, { status });
    }
    if (err instanceof StockError) {
      return NextResponse.json({ error: err.code }, { status: 400 });
    }
    throw err;
  }
}

export const POST = secureApi(POSTHandler);
