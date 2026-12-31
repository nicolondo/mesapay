import { Prisma } from "@prisma/client";
import type { Client } from "./snapshot";
import { ownerWhere, tenantModel, type DmmfField, type TenantModel } from "./tables";

// Identifiers only from the generated schema. Values (including tenant IDs)
// always go through Prisma parameters. Never SELECT * from a live table:
// during a rolling deployment there may be extra columns in the database.
function ident(name: string) {
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) throw Error("invalid_backup_identifier");
  return Prisma.raw(`"${name}"`);
}

// Same wire types as serializeRow. PostgreSQL timestamps in this schema
// are UTC without time zone, including Shift.businessDate (a DATE).
function column(f: DmmfField) {
  const value = Prisma.sql`t.${ident(f.dbName ?? f.name)}`;
  const alias = ident(f.name);
  if (f.isList) {
    if (!["Int", "String"].includes(f.type)) throw Error("unsupported_backup_list");
    return Prisma.sql`coalesce(to_json(${value}), '[]'::json) AS ${alias}`;
  }
  switch (f.type) {
    case "DateTime":
      return Prisma.sql`to_char(${value}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ${alias}`;
    case "Decimal":
    case "BigInt":
      return Prisma.sql`${value}::text AS ${alias}`;
    case "Bytes":
      return Prisma.sql`replace(encode(${value}, 'base64'), chr(10), '') AS ${alias}`;
    default:
      return Prisma.sql`${value} AS ${alias}`;
  }
}

// Only the equality, OR and to-one relations used in ownerWhere. A
// retention can outlive its concept. Unknown shapes fail closed.
function scope(model: TenantModel, where: Record<string, unknown>, depth = 0): Prisma.Sql {
  const current = depth ? ident("p" + depth) : ident("t");
  const clauses = Object.entries(where).map(([field, value]) => {
    if (field === "OR" && Array.isArray(value) && value.length) {
      return Prisma.sql`(${Prisma.join(value.map(clause => scope(model, clause, depth)), " OR ")})`;
    }
    if (value === null && model.foreignKeys.some(fk => fk.field === field && !fk.required)) {
      return Prisma.sql`${current}.${ident(field)} IS NULL`;
    }
    if (field === "restaurantId" && typeof value === "string") {
      return Prisma.sql`${current}."restaurantId" = ${value}`;
    }
    const fk = model.foreignKeys.find(key => key.relation === field);
    const parent = fk && tenantModel(fk.target);
    if (!fk || !parent || !value || typeof value !== "object") throw Error("invalid_backup_scope");
    const next = ident("p" + (depth + 1));
    return Prisma.sql`EXISTS (SELECT 1 FROM ${ident(parent.name)} ${next}
      WHERE ${next}.${ident(fk.targetField)} = ${current}.${ident(fk.field)}
        AND ${scope(parent, value as Record<string, unknown>, depth + 1)})`;
  });
  if (!clauses.length) throw Error("missing_backup_scope");
  return Prisma.join(clauses, " AND ");
}

export function needsSmallBatches(model: TenantModel) {
  return model.fields.some(f => f.type === "Bytes") || model.name === "BreBCharge";
}

/** Stream already serialized rows, without hydrating the entire Prisma graph. */
export async function* modelBatches(tx: Client, model: TenantModel, restaurantId: string) {
  const small = needsSmallBatches(model);
  await tx.$executeRaw`DECLARE backup_source NO SCROLL CURSOR FOR
    SELECT row_to_json(s)::text AS body FROM (
      SELECT ${Prisma.join(model.fields.map(column))} FROM ${ident(model.name)} t
      WHERE ${scope(model, ownerWhere(model, restaurantId))}
      ORDER BY t.${ident(model.idField)}
    ) s`;
  for (;;) {
    const batch = small
      ? await tx.$queryRaw<{ body: string }[]>`FETCH FORWARD 4 FROM backup_source`
      : await tx.$queryRaw<{ body: string }[]>`FETCH FORWARD 32 FROM backup_source`;
    if (batch.length) yield batch.map(row => row.body);
    if (batch.length < (small ? 4 : 32)) break;
  }
  await tx.$executeRaw`CLOSE backup_source`;
}
