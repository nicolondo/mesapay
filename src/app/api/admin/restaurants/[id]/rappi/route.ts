import { z } from "zod";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { encrypt } from "@/lib/crypto";
import { secureApi } from "@/lib/secureApi";
import { externalId, RappiError } from "@/lib/rappi/contract";
import { input, respond } from "@/lib/rappi/api";

const schema = z.object({
  storeId: externalId, webhookSecret: z.string().min(1).max(2048).optional(),
  enabled: z.boolean().optional(), autoAccept: z.boolean().optional(),
  pollEnabled: z.boolean().optional(), consumeStock: z.boolean().optional(),
  deadlineMinutes: z.number().int().min(1).max(6).optional(),
  cookingMinutes: z.number().int().min(1).max(360).optional(),
}).strict();

const select = {
  storeId: true, enabled: true, autoAccept: true, pollEnabled: true, consumeStock: true,
  deadlineMinutes: true, cookingMinutes: true, lastPollAt: true,
};
type Context = { params: Promise<{ id: string }> };
async function admin(ctx: Context) {
  if ((await auth())?.user?.role !== "platform_admin") throw new RappiError("forbidden", 403);
  const { id } = await ctx.params;
  if (!await db.restaurant.count({ where: { id } })) throw new RappiError("not_found", 404);
  return id;
}

export const GET = secureApi(async (_req: Request, ctx: Context) => respond(async () => {
  const restaurantId = await admin(ctx);
  return { stores: await db.rappiStore.findMany({ where: { restaurantId }, select, orderBy: { storeId: "asc" } }) };
}));

export const PUT = secureApi(async (req: Request, ctx: Context) => respond(async () => {
  const restaurantId = await admin(ctx);
  const parsed = schema.safeParse(await input(req));
  if (!parsed.success) throw new RappiError("invalid", 400);
  const { storeId, webhookSecret, ...settings } = parsed.data;
  const existing = await db.rappiStore.findUnique({ where: { storeId }, select: { restaurantId: true } });
  if (existing && existing.restaurantId !== restaurantId) throw new RappiError("store_conflict");
  const webhookSecretEnc = webhookSecret && encrypt(webhookSecret);
  if (existing) return db.rappiStore.update({
    where: { storeId, restaurantId }, data: { ...settings, webhookSecretEnc }, select,
  });
  if (!webhookSecretEnc) throw new RappiError("secret_required", 400);
  return db.rappiStore.create({ data: { ...settings, storeId, webhookSecretEnc, restaurantId }, select });
}));
