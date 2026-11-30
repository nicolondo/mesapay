import { createHash } from "node:crypto";

/**
 * LA IDENTIDAD DE UN INTENTO DE ENVÍO, guardada y no reconstruida.
 *
 * El token sólo existe en los tiquetes de caja (`kind = "pos"`). Dos
 * envíos con el mismo token son el MISMO intento, pero «el mismo
 * intento» tiene que significar «el mismo cuerpo»: si el cajero agrega
 * un plato y reintenta con el token viejo, devolver 200 le daría por
 * guardado algo que la base nunca recibió.
 *
 * Antes eso se comprobaba reconstruyendo la firma desde los
 * `OrderItem`, y fallaba en los dos sentidos: dos opciones «A» y «B»
 * daban la misma firma que una sola llamada «A|B» (con otro precio), y
 * borrar físicamente un plato dejaba `menuItemId` en null y convertía un
 * reintento legítimo en 409.
 *
 * Ahora se guarda al crear la ronda el SHA-256 del cuerpo canónico y el
 * replay compara hashes. El reintento manda la copia inmutable, así que
 * coincide por construcción, y el hash no depende del catálogo ni de lo
 * que pase después con los platos.
 */

/** Una línea tal como viaja en el cuerpo del envío, ya validada. */
export type RoundTokenLine = {
  menuItemId: string;
  qty: number;
  selections?: Record<string, string | string[]> | null;
  notes?: string | null;
};

/** JSON canónico: claves ordenadas, listas en el orden recibido. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = canonical((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

/** El cuerpo canónico del intento, como texto estable. */
export function canonicalRoundBody(lines: readonly RoundTokenLine[]): string {
  return JSON.stringify(
    canonical(
      lines.map((l) => ({
        menuItemId: l.menuItemId,
        qty: l.qty,
        selections: l.selections ?? null,
        notes: l.notes ?? null,
      })),
    ),
  );
}

/** La huella que se guarda en `Round.clientBodyHash`. */
export function roundBodyHash(lines: readonly RoundTokenLine[]): string {
  return createHash("sha256").update(canonicalRoundBody(lines)).digest("hex");
}
