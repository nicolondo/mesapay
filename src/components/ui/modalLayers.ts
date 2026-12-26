"use client";

/**
 * Capas modales del panel que NO son `<dialog>` nativos (un `<dialog>`
 * abierto con `showModal()` ya deja inerte todo lo demás).
 *
 * Regla: solo la capa modal de más arriba recibe teclado, foco y clics.
 * Cada capa se registra mientras está abierta con su NIVEL (el mismo orden
 * en que se pinta): la de arriba es la de mayor nivel y, a igual nivel, la
 * más reciente. Las capas de abajo consultan `topModalLayer()` (y si hay un
 * `<dialog>` modal abierto) para quedarse inertes mientras no estén arriba.
 */

/** Niveles: un modal de página (p. ej., «Revisar factura») y un aviso prioritario («Pidieron la cuenta»). */
export const MODAL_LEVEL = { page: 50, priority: 100 } as const;

type Layer = { element: HTMLElement; level: number; order: number };
const layers: Layer[] = [];
const listeners = new Set<() => void>();
let counter = 0;

function notify() {
  for (const listener of [...listeners]) listener();
}

/** Registra una capa abierta; devuelve cómo quitarla al cerrarse. */
export function registerModalLayer(element: HTMLElement, level: number): () => void {
  const layer = { element, level, order: ++counter };
  layers.push(layer);
  notify();
  return () => {
    const index = layers.indexOf(layer);
    if (index >= 0) layers.splice(index, 1);
    notify();
  };
}

/** La capa registrada de más arriba (null sin capas). */
export function topModalLayer(): HTMLElement | null {
  let top: Layer | null = null;
  for (const layer of layers) {
    if (!top || layer.level > top.level || (layer.level === top.level && layer.order > top.order)) top = layer;
  }
  return top?.element ?? null;
}

/** Avisa cuando se abre o se cierra una capa. */
export function subscribeModalLayers(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
