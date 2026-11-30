/**
 * EL TOKEN DE RONDA — la clave de idempotencia del POS de caja.
 *
 * Sólo se usa en los tiquetes de caja (`kind = "pos"`). En cualquier otra
 * mesa el campo se ignora por completo: no se lee ni se guarda, así que
 * mesas, recogida, factura manual y mostrador clásico se comportan byte a
 * byte como antes aunque alguien mande el token.
 *
 * Dos envíos con el mismo token son el MISMO intento. Pero «el mismo
 * intento» tiene que significar «el mismo cuerpo»: si el cajero agrega un
 * plato y reintenta con el token viejo, devolver 200 de la ronda vieja le
 * daría por guardado algo que la base nunca recibió. Por eso se compara,
 * y si no coincide se responde 409 en vez de 200.
 */

/** Una línea tal como viaja en el cuerpo del envío. */
export type RoundTokenLine = {
  menuItemId: string;
  qty: number;
  selections?: Record<string, string | string[]> | null;
  notes?: string | null;
};

/** Una línea tal como quedó guardada en la ronda. */
export type StoredRoundLine = {
  menuItemId: string | null;
  qty: number;
  modifierSelections: unknown;
  notes: string | null;
};

/**
 * Firma canónica de una línea: el plato, la cantidad, las opciones y la
 * nota. Las opciones se ordenan —tanto las claves como los valores de una
 * casilla múltiple— para que el orden en que el cajero las tocó no cambie
 * la firma. Una nota vacía y una nota ausente son lo mismo.
 */
function lineSignature(
  menuItemId: string | null,
  qty: number,
  selections: unknown,
  notes: string | null | undefined,
): string {
  const sel = selections && typeof selections === "object" ? (selections as Record<string, unknown>) : {};
  const flat = Object.keys(sel)
    .sort()
    .map((k) => {
      const v = sel[k];
      const list = Array.isArray(v) ? [...v].map(String).sort() : [String(v)];
      return `${k}=${list.join("|")}`;
    })
    .join(";");
  return `${menuItemId ?? ""}·${qty}·${flat}·${(notes ?? "").trim()}`;
}

/** Las firmas de un cuerpo, ordenadas: el orden de los platos no importa. */
export function roundBodySignature(lines: readonly RoundTokenLine[]): string[] {
  return lines
    .map((l) => lineSignature(l.menuItemId, l.qty, l.selections, l.notes))
    .sort();
}

/** Las firmas de lo que de verdad quedó guardado en la ronda. */
export function storedRoundSignature(lines: readonly StoredRoundLine[]): string[] {
  return lines
    .map((l) => lineSignature(l.menuItemId, l.qty, l.modifierSelections, l.notes))
    .sort();
}

/**
 * ¿El reintento manda exactamente lo mismo que ya se guardó?
 *
 * Se comparan TODAS las líneas de la ronda, incluidas las que alguien
 * canceló después: cancelar no borra la fila, así que la firma de un
 * envío no cambia porque más tarde se anule un plato.
 */
export function sameRoundBody(
  stored: readonly StoredRoundLine[],
  body: readonly RoundTokenLine[],
): boolean {
  const a = storedRoundSignature(stored);
  const b = roundBodySignature(body);
  return a.length === b.length && a.every((x, i) => x === b[i]);
}
