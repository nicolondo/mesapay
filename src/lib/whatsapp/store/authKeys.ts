import { lockAuthKeys } from "./locks";
import { storeTransaction } from "./retry";
import { decrypt, encrypt } from "@/lib/crypto";
import { db } from "@/lib/db";
import { lockActiveLease } from "./connection";

export class AuthCorrupt extends Error {}
function plaintext(value: string) {
  try { return decrypt(value); } catch { throw new AuthCorrupt("WA_AUTH_CORRUPT"); }
}

// El adaptador serializa/deserializa con BufferJSON. La tienda sólo conoce
// cadenas opacas, incluyendo creds, categorías futuras y bajas en el mismo lote.
type Key = { type: string; keyId: string };
type Change = Key & { value: string | null };

export async function get(type: string, keyId: string) {
  const row = await db.waAuthKey.findUnique({ where: { type_keyId: { type, keyId } } });
  return row ? plaintext(row.valueEnc) : null;
}

export async function getMany(type: string, ids: string[]) {
  const rows = await db.waAuthKey.findMany({ where: { type, keyId: { in: ids } } });
  return new Map(rows.map(row => [row.keyId, plaintext(row.valueEnc)]));
}

export async function setMany(changes: Change[], epoch?: number) {
  const values = changes.map(({ type, keyId, value }) => ({
    type, keyId, valueEnc: value === null ? null : encrypt(value),
  }));
  await storeTransaction(async tx => {
    if (epoch !== undefined && !await lockActiveLease(tx, epoch)) throw new Error("WA_LEASE_LOST");
    // Una actualización en vuelo al pedir logout ya no puede guardar
    // credenciales. No abortar el cierre del socket por una baja voluntaria.
    if (epoch !== undefined && !await tx.waConnection.findFirst({
      where: { id: "platform", desiredState: "connected", leaseEpoch: epoch }, select: { id: true },
    })) throw new Error("WA_DISCONNECT_PENDING");
    // Un bloque de historial puede aportar miles de secretos. Evitar una
    // ida y vuelta por clave. La última operación gana para cada (type,keyId).
    await lockAuthKeys(tx);
    const batch = JSON.stringify(values);
    await tx.$executeRaw`
      WITH last AS (
        SELECT DISTINCT ON (entry->>'type', entry->>'keyId')
          entry->>'type' AS type, entry->>'keyId' AS id, entry->>'valueEnc' AS value
        FROM jsonb_array_elements(${batch}::jsonb) WITH ORDINALITY AS data(entry, pos)
        ORDER BY entry->>'type', entry->>'keyId', pos DESC
      ), removed AS (
        DELETE FROM "WaAuthKey" k USING last l
        WHERE k.type = l.type AND k."keyId" = l.id AND l.value IS NULL
      )
      INSERT INTO "WaAuthKey" (type, "keyId", "valueEnc", "updatedAt")
        SELECT type, id, value, clock_timestamp() AT TIME ZONE 'UTC' FROM last WHERE value IS NOT NULL
        ON CONFLICT (type, "keyId") DO UPDATE
          SET "valueEnc" = excluded."valueEnc", "updatedAt" = excluded."updatedAt"`;
  }, { timeout: 20_000 });
}

export async function listIds(type: string) {
  const rows = await db.waAuthKey.findMany({ where: { type }, select: { keyId: true }, orderBy: { keyId: "asc" } });
  return rows.map(row => row.keyId);
}

export async function deleteMany(keys: Key[]) {
  return storeTransaction(async tx => {
    await lockAuthKeys(tx);
    return tx.waAuthKey.deleteMany({ where: { OR: keys } });
  });
}

export async function clearAll(epoch?: number) {
  return storeTransaction(async tx => {
    if (epoch !== undefined && !await lockActiveLease(tx, epoch)) throw new Error("WA_LEASE_LOST");
    await lockAuthKeys(tx);
    return tx.waAuthKey.deleteMany();
  });
}
