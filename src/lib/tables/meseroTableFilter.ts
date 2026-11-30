// El filtro de mesas de un mesero, aparte del resto de `meseroScope.ts`.
//
// Vive solo porque es PURO: el módulo grande importa `@/auth` y `@/lib/db`,
// y eso lo vuelve inimportable desde una prueba de integración. Acá la
// regla se puede componer y verificar contra PostgreSQL sin arrastrar
// next-auth.
import type { Prisma } from "@prisma/client";

export type MeseroScope = {
  // Whether the current user is a scoped mesero. False for everyone else
  // and for meseros with an empty assignment list.
  scoped: boolean;
  // The set of table numbers the user is allowed to see. Null = no
  // restriction (the caller skips the filter entirely).
  tableNumbers: number[] | null;
  // Las facturas manuales (mesas `kind = manual`) son de caja, no del
  // salón: un mesero no las ve NUNCA, tenga o no sección asignada. Para
  // los demás roles no aplica.
  hideManual: boolean;
};

/**
 * Convenience: build a Prisma-compatible `Table` filter from a scope.
 * Returns undefined when there's no restriction so the caller can
 * spread it into a `where` without adding a clause. Para un mesero
 * siempre hay algo que filtrar (las facturas manuales), aunque no
 * tenga sección asignada.
 */
export function meseroTableWhere(
  scope: MeseroScope,
): Prisma.TableWhereInput | undefined {
  const where: Prisma.TableWhereInput = {};
  if (scope.scoped && scope.tableNumbers) {
    where.number = { in: scope.tableNumbers };
  }
  if (scope.hideManual) {
    where.kind = { not: "manual" };
  }
  return Object.keys(where).length > 0 ? where : undefined;
}
