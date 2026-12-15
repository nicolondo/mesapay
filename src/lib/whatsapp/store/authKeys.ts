import { decrypt, encrypt } from "@/lib/crypto";
import { db } from "@/lib/db";

// El adaptador serializa/deserializa con BufferJSON. La tienda sólo conoce
// cadenas opacas, incluyendo creds, categorías futuras y bajas en el mismo lote.
type Key = { type: string; keyId: string };
type Change = Key & { value: string | null };

export async function get(type: string, keyId: string) {
  const row = await db.waAuthKey.findUnique({ where: { type_keyId: { type, keyId } } });
  return row ? decrypt(row.valueEnc) : null;
}

export async function getMany(type: string, ids: string[]) {
  const rows = await db.waAuthKey.findMany({ where: { type, keyId: { in: ids } } });
  return new Map(rows.map(row => [row.keyId, decrypt(row.valueEnc)]));
}

export async function setMany(changes: Change[]) {
  await db.$transaction(changes.map(({ type, keyId, value }) => {
    if (value === null) return db.waAuthKey.deleteMany({ where: { type, keyId } });
    const valueEnc = encrypt(value);
    return db.waAuthKey.upsert({
      where: { type_keyId: { type, keyId } }, create: { type, keyId, valueEnc }, update: { valueEnc },
    });
  }));
}

export async function listIds(type: string) {
  const rows = await db.waAuthKey.findMany({ where: { type }, select: { keyId: true }, orderBy: { keyId: "asc" } });
  return rows.map(row => row.keyId);
}

export async function deleteMany(keys: Key[]) {
  return db.waAuthKey.deleteMany({ where: { OR: keys } });
}

export async function clearAll() {
  return db.waAuthKey.deleteMany();
}
