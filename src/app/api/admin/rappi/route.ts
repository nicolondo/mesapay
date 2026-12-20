import { z } from "zod";
import { env } from "@/lib/env";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { secureApi } from "@/lib/secureApi";
import { input, respond } from "@/lib/rappi/api";
import { RappiError } from "@/lib/rappi/contract";
import { configured, eventPatch, platformSecrets, rotate } from "@/lib/rappi/secrets";

async function admin() {
  if ((await auth())?.user?.role !== "platform_admin") throw new RappiError("forbidden", 403);
}

export const GET = secureApi(async () => respond(async () => {
  await admin();
  const config = await db.platformConfig.findUnique({ where: { id: "singleton" }, select: { rappiPaused: true } });
  return { configuredEvents: configured(await platformSecrets()), paused: !!config?.rappiPaused, mode: env.RAPPI_MODE };
}));

export const PUT = secureApi(async (req: Request) => respond(async () => {
  await admin();
  const parsed = z.strictObject({ eventSecrets: eventPatch, paused: z.boolean().optional() }).safeParse(await input(req));
  if (!parsed.success) throw new RappiError("invalid", 400);
  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(748, 1)`;
    const rappiSecretsEnc = rotate(await platformSecrets(tx), parsed.data.eventSecrets);
    const rappiPaused = parsed.data.paused;
    await tx.platformConfig.upsert({
      where: { id: "singleton" }, create: { id: "singleton", rappiSecretsEnc, rappiPaused }, update: { rappiSecretsEnc, rappiPaused },
    });
    return { configuredEvents: configured(rappiSecretsEnc) };
  });
}));
