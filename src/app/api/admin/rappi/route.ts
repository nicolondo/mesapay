import { z } from "zod";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { secureApi } from "@/lib/secureApi";
import { input, respond } from "@/lib/rappi/api";
import { RappiError } from "@/lib/rappi/contract";
import { configured, eventPatch, platformSecrets, rotate } from "@/lib/rappi/secrets";

async function admin() {
  if ((await auth())?.user?.role !== "platform_admin") throw new RappiError("forbidden", 403);
}

export const GET = secureApi(async (_req: Request) => respond(async () => {
  await admin();
  return { configuredEvents: configured(await platformSecrets()) };
}));

export const PUT = secureApi(async (req: Request) => respond(async () => {
  await admin();
  const parsed = z.strictObject({ eventSecrets: eventPatch }).safeParse(await input(req));
  if (!parsed.success) throw new RappiError("invalid", 400);
  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(748, 1)`;
    const rappiSecretsEnc = rotate(await platformSecrets(tx), parsed.data.eventSecrets);
    await tx.platformConfig.upsert({
      where: { id: "singleton" }, create: { id: "singleton", rappiSecretsEnc }, update: { rappiSecretsEnc },
    });
    return { configuredEvents: configured(rappiSecretsEnc) };
  });
}));
