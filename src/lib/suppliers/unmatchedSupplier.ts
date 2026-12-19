// Proveedor ESCRITO pero no elegido de la lista — lógica pura del campo.
//
// El buscador de proveedores deja escribir libremente; si el texto no se
// convierte en un proveedor elegido (o creado), el formulario quedaría sin
// proveedor y lo escrito se perdería en silencio. Estas funciones deciden
// cuándo hay texto pendiente y cuándo se marca el error.

/** Lo escrito que NO corresponde a un proveedor elegido; null si no hay. */
export function unmatchedSupplierText(value: string | null, query: string | null): string | null {
  if (value !== null || query === null) return null;
  const trimmed = query.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * ¿Se pinta el error en el campo? Hay texto sin elegir, el operador ya
 * salió del campo o intentó guardar, y no está abierta el alta rápida
 * (mientras crea el proveedor, el error estorba).
 */
export function showUnmatchedSupplierError(s: {
  unmatched: string | null;
  checked: boolean;
  creating: boolean;
}): boolean {
  return s.unmatched !== null && s.checked && !s.creating;
}

/** Al guardar: con texto sin elegir NO se guarda (ni sin proveedor ni con otro). */
export function unmatchedSupplierBlocksSave(unmatched: string | null): boolean {
  return unmatched !== null;
}
