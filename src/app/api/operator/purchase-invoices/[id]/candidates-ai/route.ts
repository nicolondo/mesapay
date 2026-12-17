import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { getErpContext, isDenied } from "@/lib/erp/access";
import { PurchaseInvoiceSchema } from "@/lib/anthropic";
import { matchInvoice } from "@/lib/erp/invoiceMatch";
import { loadInvoiceMatchContext } from "@/lib/erp/invoiceMatchContext";
import { decideInvoiceCandidatesWithAi } from "@/lib/erp/invoiceCandidateAi";
import { allowIngredientMatchAi } from "@/lib/erp/invoiceCandidateAiLimit";
import { MAX_AI_CANDIDATES, type AiLineInput } from "@/lib/erp/invoiceCandidateAiShared";
import type { ModuleSlug } from "@/lib/modules";
import { locales } from "@/i18n/config";

export const dynamic = "force-dynamic";

const GATE: ModuleSlug[] = ["purchasing"];

const bodySchema = z.object({
  /** Proveedor elegido en la revisión (cambia alias y señales). */
  supplierId: z.string().trim().min(1).max(40).nullable().optional(),
  /** Solo estas líneas (las que siguen por decidir en la pantalla). */
  sourceLineIndexes: z.array(z.number().int().min(0).max(1000)).max(200).optional(),
  locale: z.enum(locales).optional(),
});

/**
 * Recomendación de la IA para las líneas «por decidir» de una factura YA
 * leída y guardada (no la vuelve a leer). Los candidatos los recalcula el
 * servidor con el catálogo del comercio de la sesión: el cliente no puede
 * proponer insumos. No guarda nada.
 *  · 200 `{ decisions }` (puede venir vacía);
 *  · 404 / 409 factura ajena o ya confirmada;
 *  · 429 `rate_limited` cupo del comercio agotado;
 *  · 502 `ai_unavailable` sin API key o el modelo falló — la revisión sigue igual.
 */
async function POSTHandler(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid" }, { status: 400 });
  const b = parsed.data;
  const { id } = await params;
  const upload = await db.purchaseInvoiceUpload.findUnique({
    where: { id },
    select: { restaurantId: true, status: true, extraction: true },
  });
  if (!upload || upload.restaurantId !== ctx.restaurantId) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  if (upload.status !== "pending") return NextResponse.json({ error: "not_pending" }, { status: 409 });
  const extraction = PurchaseInvoiceSchema.safeParse(upload.extraction);
  if (!extraction.success) return NextResponse.json({ decisions: [] });
  if (b.supplierId) {
    const supplier = await db.supplier.findFirst({
      where: { id: b.supplierId, restaurantId: ctx.restaurantId, active: true },
      select: { id: true },
    });
    if (!supplier) return NextResponse.json({ error: "supplier_not_found" }, { status: 404 });
  }
  const matchCtx = await loadInvoiceMatchContext(ctx.restaurantId, extraction.data.lines.map((line) => line.description));
  // La IA recibe exactamente los candidatos que ve la pantalla; solo recomienda.
  const match = matchInvoice(extraction.data, matchCtx, b.supplierId ?? undefined, MAX_AI_CANDIDATES);
  const wanted = b.sourceLineIndexes ? new Set(b.sourceLineIndexes) : null;
  const presentations = new Map<string, string[]>();
  for (const item of matchCtx.priceList) {
    presentations.set(item.ingredientId, [...(presentations.get(item.ingredientId) ?? []), item.presentationLabel]);
  }
  const lines: AiLineInput[] = match.lines.flatMap((line, index) => {
    const sourceLineIndex = line.sourceLineIndex ?? index;
    // Líneas por decidir y del bloque de nuevos que tengan parecidos («mismo tipo»).
    if (line.decision === "auto" || !line.candidates?.length || (wanted && !wanted.has(sourceLineIndex))) return [];
    return [{
      sourceLineIndex,
      text: line.line.description,
      unit: line.line.unit,
      candidates: line.candidates.map((c) => ({
        id: c.id, name: c.name, measureKind: c.measureKind, active: c.active,
        presentations: [...new Set(presentations.get(c.id) ?? [])],
        conflicts: c.conflicts,
      })),
    }];
  });
  // Nada que decidir: no se gasta cupo ni se llama a la IA.
  if (lines.length === 0) return NextResponse.json({ decisions: [] });
  if (!(await allowIngredientMatchAi(ctx.restaurantId))) {
    return NextResponse.json({ error: "rate_limited" }, { status: 429 });
  }
  const result = await decideInvoiceCandidatesWithAi({ lines, locale: b.locale });
  if (!result.ok) {
    if (result.error === "nothing_to_decide") return NextResponse.json({ decisions: [] });
    return NextResponse.json({ error: result.error }, { status: 502 });
  }
  return NextResponse.json({ decisions: result.decisions });
}

export const POST = secureApi(POSTHandler);
