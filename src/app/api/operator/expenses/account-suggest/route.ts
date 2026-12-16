import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { getErpContext, isDenied } from "@/lib/erp/access";
import { chooseExpenseAccountWithAi } from "@/lib/erp/chartAi";
import { hasEnoughExpenseData } from "@/lib/erp/expenseAccountAi";
import { allowExpenseAccountAi } from "@/lib/erp/expenseAccountAiLimit";
import { EXPENSE_DOCUMENT_TYPES } from "@/lib/erp/expenseTax";
import type { ModuleSlug } from "@/lib/modules";
import { locales } from "@/i18n/config";

export const dynamic = "force-dynamic";

const GATE: ModuleSlug[] = ["accounting"];
/** Cuerpo máximo: cuatro campos cortos; nada justifica más. */
const MAX_BODY_BYTES = 4_096;

const bodySchema = z.object({
  description: z.string().trim().max(300).optional().nullable(),
  category: z.string().trim().max(60).optional().nullable(),
  supplierId: z.string().trim().min(1).max(40).optional().nullable(),
  documentType: z.enum(EXPENSE_DOCUMENT_TYPES).optional().nullable(),
  /** Idioma de la interfaz: en él viene el motivo. */
  locale: z.enum(locales).optional(),
});

/**
 * «Sugerir con IA» de la cuenta del gasto: elige una cuenta EXISTENTE del
 * plan del comercio (gasto/costo, imputable). No guarda nada.
 *  · 400 `invalid` cuerpo inválido o demasiado grande;
 *  · 422 `insufficient_data` sin descripción ni categoría;
 *  · 422 `no_match` / `empty_chart` sin cuenta adecuada;
 *  · 429 `rate_limited` el comercio gastó su cupo (por minuto o por día);
 *  · 502 `ai_unavailable` sin API key o el modelo falló.
 * El proveedor se busca por id DENTRO del comercio de la sesión: el de otro
 * comercio no aporta su nombre.
 */
async function POSTHandler(req: Request) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const raw = await req.text().catch(() => "");
  if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  let json: unknown = null;
  try {
    json = JSON.parse(raw);
  } catch {
    json = null;
  }
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  const b = parsed.data;
  // Sin datos no se gasta cupo: se rechaza antes de contar.
  if (!hasEnoughExpenseData({ description: b.description, category: b.category })) {
    return NextResponse.json({ error: "insufficient_data" }, { status: 422 });
  }
  if (!(await allowExpenseAccountAi(ctx.restaurantId))) {
    const res = NextResponse.json({ error: "rate_limited" }, { status: 429 });
    res.headers.set("Retry-After", "60");
    return res;
  }
  const supplier = b.supplierId
    ? await db.supplier.findFirst({
        where: { id: b.supplierId, restaurantId: ctx.restaurantId },
        select: { name: true },
      })
    : null;
  const r = await chooseExpenseAccountWithAi({
    restaurantId: ctx.restaurantId,
    country: ctx.country,
    locale: b.locale ?? "es",
    input: {
      description: b.description ?? null,
      category: b.category ?? null,
      supplierName: supplier?.name ?? null,
      documentType: b.documentType ?? null,
    },
  });
  if (!r.ok) {
    const status = r.error === "ai_unavailable" ? 502 : 422;
    return NextResponse.json({ error: r.error }, { status });
  }
  return NextResponse.json({ choice: r.choice });
}

export const POST = secureApi(POSTHandler);
