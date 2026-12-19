import { secureApi } from "@/lib/secureApi";
import { input, operator, respond } from "@/lib/rappi/api";
import { actionSchema, RappiError } from "@/lib/rappi/contract";
import { act } from "@/lib/rappi/orders";

export const POST = secureApi(async (req: Request, ctx: { params: Promise<{ id: string }> }) =>
  respond(async () => {
    const restaurantId = await operator();
    const parsed = actionSchema.safeParse(await input(req));
    if (!parsed.success) throw new RappiError("invalid", 400);
    return act(restaurantId, (await ctx.params).id, parsed.data);
  }));
