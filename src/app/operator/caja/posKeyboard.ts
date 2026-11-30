/**
 * El teclado de la caja. Puro, para poder probar la única regla que de
 * verdad importa: UN ATAJO NO SE DISPARA MIENTRAS ALGUIEN ESCRIBE.
 *
 * Sin esto, teclear «2» en la nota de un capuchino elegía la segunda
 * opción del grupo de tamaño —con su recargo— y dejaba la nota vacía; y
 * Enter desde el textarea agregaba el plato en vez de hacer un salto de
 * línea. El cajero no tiene cómo enterarse de que el precio cambió.
 */
export type KeyTarget = { tagName?: string | null; isContentEditable?: boolean } | null;

const EDITABLE_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);

export function isTypingTarget(target: KeyTarget): boolean {
  if (!target) return false;
  if (target.isContentEditable === true) return true;
  return EDITABLE_TAGS.has((target.tagName ?? "").toUpperCase());
}
