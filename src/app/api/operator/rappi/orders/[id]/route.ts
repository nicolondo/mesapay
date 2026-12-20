import { auth } from "@/auth";
import { db } from "@/lib/db";
import { platformClient } from "@/lib/rappi/client";
import { secureApi } from "@/lib/secureApi";
import { input, operator, respond } from "@/lib/rappi/api";
import { actionSchema, deviceId, RappiError } from "@/lib/rappi/contract";
import { act } from "@/lib/rappi/orders";

export const GET = secureApi(async (_req: Request, ctx: { params: Promise<{ id: string }> }) =>
  respond(async () => {
    const restaurantId = await operator();
    const row = await db.rappiOrder.findFirst({
      where: { id: (await ctx.params).id, store: { restaurantId, enabled: true }, state: { in: ["accepted", "ready"] } },
      select: { externalId: true, store: { select: { storeId: true, restaurant: { select: { country: true } } } } },
    });
    if (!row) throw new RappiError("not_found", 404);
    const client = await platformClient(row.store.restaurant.country);
    return { code: await client.handoff(row.store.storeId, row.externalId) };
  }));

export const POST = secureApi(async (req: Request, ctx: { params: Promise<{ id: string }> }) =>
  respond(async () => {
    const restaurantId = await operator();
    const parsed = actionSchema.safeParse(await input(req));
    if (!parsed.success) throw new RappiError("invalid", 400);
    const user = (await auth())?.user;
    if (!user) throw new RappiError("forbidden", 403);
    return act(restaurantId, (await ctx.params).id, parsed.data, undefined, user.name || user.email || user.id,
      req.headers.get("X-Rappi-Version"), deviceId(req));
  }));
