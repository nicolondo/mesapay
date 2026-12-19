import { z } from "zod";
import { getTranslations } from "next-intl/server";
import { getErpContext, isDenied } from "@/lib/erp/access";
import { ExpenseBusyError } from "@/lib/erp/expenseTxRetry";
import { mergeIngredient, MergeError } from "@/lib/erp/ingredientMerge";
import { ID_PATTERN } from "@/lib/erp/movementLedger";
import { secureApi } from "@/lib/secureApi";

const id = z.string().regex(ID_PATTERN);
const request = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("preview"), targetId: id }),
  z.strictObject({ action: z.literal("confirm"), targetId: id, token: z.string().regex(/^[a-f0-9]{64}$/), irreversible: z.literal(true) }),
]);

async function POSTHandler(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getErpContext(["inventory", "purchasing", "recipes"]);
  if (isDenied(ctx)) return Response.json({ error: ctx.error }, { status: ctx.status });
  if (!ctx.userId) return Response.json({ error: "unauthorized" }, { status: 401 });
  const { id: sourceId } = await params;
  const body = request.safeParse(await req.json().catch(() => null));
  if (!id.safeParse(sourceId).success || !body.success) return Response.json({ error: "invalid" }, { status: 400 });
  const t = await getTranslations("opIngredientMerge");
  try {
    const result = await mergeIngredient({
      restaurantId: ctx.restaurantId, sourceId, targetId: body.data.targetId,
      confirm: body.data.action === "confirm" ? {
        token: body.data.token, userId: ctx.userId, summary: (source, target) => t("audit", { source, target }),
      } : undefined,
    });
    return Response.json(result);
  } catch (err) {
    if (err instanceof MergeError) return Response.json({ error: err.code, details: err.details }, { status: err.code === "missing" ? 404 : 409 });
    if (err instanceof ExpenseBusyError) return Response.json({ error: "busy" }, { status: 409 });
    throw err;
  }
}

export const POST = secureApi(POSTHandler);
