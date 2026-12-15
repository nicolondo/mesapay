/** Selección completa del texto de búsqueda (Safari/iOS). */
export function selectAllSearchInput(el: HTMLInputElement) {
  const len = el.value.length;
  if (len === 0) return;
  const select = () => {
    try {
      el.setSelectionRange(0, len);
    } catch {
      /* type=search en algunos motores */
    }
  };
  const run = () => {
    requestAnimationFrame(() => {
      select();
      setTimeout(select, 0);
      setTimeout(select, 50);
    });
  };
  run();
}

/** Tras un clic en un campo con texto, el motor suele poner el caret al final; esto lo anula. */
export function onSearchInputPointerUp(el: HTMLInputElement) {
  if (el.value.length === 0) return;
  selectAllSearchInput(el);
}

/** En táctil, al limpiar conviene cerrar el teclado con blur. */
export function shouldBlurSearchOnClear(): boolean {
  if (typeof window === "undefined") return false;
  return window.matchMedia("(pointer: coarse)").matches;
}