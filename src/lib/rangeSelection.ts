// Selección por RANGO con Shift sobre una lista — LÓGICA PURA, sin React.
//
// Marcar uno y Shift+marcar otro aplica a TODO el tramo entre los dos, en el
// orden que se está viendo (el filtro y el orden de la pantalla, no el de la
// base). Lo que se aplica es lo que pasaría con la casilla que se pulsó: si
// esa queda marcada, el tramo se marca; si queda desmarcada, el tramo se
// desmarca. Es la convención de un explorador de archivos y de una hoja de
// cálculo.
//
// La selección es un conjunto de ids y puede contener ids que hoy no están
// a la vista (otro filtro, otra página): esta función nunca los pierde.

export type RangeSelectionResult = {
  selected: ReadonlySet<string>;
  /** Fila sobre la que se apoya el próximo Shift (la que se acaba de pulsar). */
  anchor: string;
};

/**
 * Aplica un clic en la casilla de `id`.
 *
 * @param selected  selección actual (no se modifica).
 * @param order     ids EN EL ORDEN VISIBLE (ya filtrados y ordenados).
 * @param id        fila pulsada.
 * @param anchor    última fila pulsada sin Shift, o null.
 * @param shift     ¿venía con Shift hundido?
 */
export function applyRangeSelection(
  selected: ReadonlySet<string>,
  order: readonly string[],
  id: string,
  anchor: string | null,
  shift: boolean,
): RangeSelectionResult {
  const next = new Set(selected);
  // Lo que pasaría con la casilla pulsada: eso es lo que se aplica al tramo.
  const turningOn = !next.has(id);
  const from = anchor == null ? -1 : order.indexOf(anchor);
  const to = order.indexOf(id);
  // Sin Shift, sin ancla válida o con la fila fuera de lo visible: una sola.
  const range =
    shift && from >= 0 && to >= 0
      ? order.slice(Math.min(from, to), Math.max(from, to) + 1)
      : [id];
  for (const rowId of range) {
    if (turningOn) next.add(rowId);
    else next.delete(rowId);
  }
  return { selected: next, anchor: id };
}

/** Cuántos seleccionados quedan FUERA de lo que se está viendo. */
export function selectedOutsideCount(
  selected: ReadonlySet<string>,
  visible: readonly string[],
): number {
  const shown = new Set(visible);
  let count = 0;
  for (const id of selected) if (!shown.has(id)) count += 1;
  return count;
}
