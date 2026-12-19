import { z } from "zod";
import { decrypt, encrypt, tryDecrypt } from "@/lib/crypto";
import { db } from "@/lib/db";
import { RappiError } from "./contract";
import { validSignature } from "./payload";

const kinds = z.enum(["NEW_ORDER", "NEW_ORDER_SCHEDULED", "NEW_ORDER_SCHEDULED_CANCELLED", "ORDER_EVENT_CANCEL", "PING"]);
export const key = z.string().min(1).max(2048);
export const eventPatch = z.partialRecord(kinds, key.nullable());
const bundle = z.partialRecord(kinds, key);
type Secrets = z.infer<typeof bundle>;

function open(cipher?: string | null): Secrets {
  if (!cipher) return {};
  try { return bundle.parse(JSON.parse(decrypt(cipher))); }
  catch { throw new RappiError("key_unavailable", 503); }
}

export function rotate(cipher: string | null | undefined, patch: z.infer<typeof eventPatch>) {
  const current = open(cipher);
  for (const kind of kinds.options) {
    const value = patch[kind];
    if (value === null) delete current[kind];
    else if (value !== undefined) current[kind] = value;
  }
  return Object.keys(current).length ? encrypt(JSON.stringify(current)) : null;
}

export function configured(cipher?: string | null) {
  return Object.keys(open(cipher)).sort();
}

export async function platformSecrets(client: Pick<typeof db, "platformConfig"> = db) {
  return (await client.platformConfig.findUnique({
    where: { id: "singleton" }, select: { rappiSecretsEnc: true },
  }))?.rappiSecretsEnc ?? null;
}

export function authenticate(raw: Buffer, header: string, event: string, platform: string | null,
  store: { webhookSecretEnc: string | null; eventSecretsEnc: string | null } | null) {
  const kind = kinds.parse(event);
  const candidates = [open(platform)[kind], open(store?.eventSecretsEnc)[kind], tryDecrypt(store?.webhookSecretEnc)];
  // Tres MAC y tres comparaciones completas, incluso sin tienda o sin claves.
  let matches = 0;
  for (const secret of candidates) {
    const match = validSignature(raw, header, secret ?? "unused-slot");
    matches |= Number(match) & Number(!!secret);
  }
  return matches !== 0 && !!store;
}
