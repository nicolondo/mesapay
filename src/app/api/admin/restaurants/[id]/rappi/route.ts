import { z } from "zod";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { configured, eventPatch, key, platformSecrets, rotate } from "@/lib/rappi/secrets";
import { encrypt } from "@/lib/crypto";
import { secureApi } from "@/lib/secureApi";
import { externalId, RappiError } from "@/lib/rappi/contract";
import { input, respond } from "@/lib/rappi/api";

const schema = z.object({
  storeId: externalId, webhookSecret: key.nullish(), eventSecrets: eventPatch.optional(),
  enabled: z.boolean().optional(), autoAccept: z.boolean().optional(),
  pollEnabled: z.boolean().optional(), consumeStock: z.boolean().optional(),
  deadlineMinutes: z.number().int().min(1).max(6).optional(),
  cookingMinutes: z.number().int().min(1).max(360).optional(),
}).strict();

const select = {
  webhookSecretEnc: true, eventSecretsEnc: true,
  storeId: true, enabled: true, autoAccept: true, pollEnabled: true, consumeStock: true,
  deadlineMinutes: true, cookingMinutes: true, lastPollAt: true,
};
function present<T extends { webhookSecretEnc: string | null; eventSecretsEnc: string | null }>(row: T) {
  const { webhookSecretEnc, eventSecretsEnc, ...settings } = row;
  return { ...settings, hasSecret: !!webhookSecretEnc, configuredEvents: configured(eventSecretsEnc) };
}

type Context = { params: Promise<{ id: string }> };
async function admin(ctx: Context) {
  if ((await auth())?.user?.role !== "platform_admin") throw new RappiError("forbidden", 403);
  const { id } = await ctx.params;
  if (!await db.restaurant.count({ where: { id } })) throw new RappiError("not_found", 404);
  return id;
}

export const GET = secureApi(async (_req: Request, ctx: Context) => respond(async () => {
  const restaurantId = await admin(ctx);
  return {
    stores: (await db.rappiStore.findMany({ where: { restaurantId }, select, orderBy: { storeId: "asc" } })).map(present),
    platformEvents: configured(await platformSecrets()),
  };
}));

export const PUT = secureApi(async (req: Request, ctx: Context) => respond(async () => {
  const restaurantId = await admin(ctx);
  const parsed = schema.safeParse(await input(req));
  if (!parsed.success) throw new RappiError("invalid", 400);
  const { storeId, webhookSecret, eventSecrets, ...settings } = parsed.data;
  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${storeId}), 748)`;
    const existing = await tx.rappiStore.findUnique({ where: { storeId } });
    if (existing && existing.restaurantId !== restaurantId) throw new RappiError("store_conflict");
    const webhookSecretEnc = webhookSecret === undefined ? existing?.webhookSecretEnc
      : webhookSecret === null ? null : encrypt(webhookSecret);
    const eventSecretsEnc = eventSecrets ? rotate(existing?.eventSecretsEnc, eventSecrets) : existing?.eventSecretsEnc;
    if (!existing && !webhookSecretEnc && !eventSecretsEnc && !await platformSecrets(tx))
      throw new RappiError("secret_required", 400);
    const data = { ...settings, webhookSecretEnc, eventSecretsEnc };
    return present(existing
      ? await tx.rappiStore.update({ where: { storeId, restaurantId }, data, select })
      : await tx.rappiStore.create({ data: { ...data, storeId, restaurantId }, select }));
  });
}));
