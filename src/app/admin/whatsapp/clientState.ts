// Lógica pura de la pantalla del panel (sin React), con pruebas unitarias.

/** Un intento de envío: la clave vale sólo para ESE texto. */
export type Attempt = { key: string; text: string };

/**
 * Clave de idempotencia para enviar `text`. Se reutiliza sólo si es el mismo
 * texto del intento anterior (un reintento tras un corte de red: el servidor
 * lo cuenta una vez). Si el texto cambió, la clave es nueva. Tras éxito o
 * tras un `key_conflict` el llamador descarta el intento.
 */
export function attemptFor(previous: Attempt | null, text: string, newKey: () => string): Attempt {
  return previous && previous.text === text ? previous : { key: newKey(), text };
}

type Identified = { id: string };

/**
 * Refresco de la lista. `fresh` es la primera página con los filtros
 * vigentes, pedida con tantos elementos como ya había cargados (hasta un
 * tope). Si cubrió todo lo cargado, la reemplaza entera: un chat excluido o
 * que ya no cumple el filtro desaparece. Si había más de lo que cabe en el
 * refresco, se conserva la cola sin duplicados.
 */
export function refreshedList<T extends Identified>(current: readonly T[], fresh: readonly T[], requested: number): T[] {
  if (current.length <= requested) return [...fresh];
  const seen = new Set(fresh.map(item => item.id));
  return [...fresh, ...current.slice(requested).filter(item => !seen.has(item.id))];
}
