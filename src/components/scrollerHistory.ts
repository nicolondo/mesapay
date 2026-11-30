// Only the token travels with the browser history entry. Positions belong to
// this mount, even when two entries have the same URL.
export type ScrollEntry = {
  href: string;
  top: number;
  from: string | null;
  /** href del enlace por el que se salió de esta entrada: al volver se le
   *  devuelve el foco, que si no se queda en el <body> y el teclado y el
   *  lector de pantalla pierden el sitio. */
  link?: string;
};

/** Cuánto se espera a que la posición sea alcanzable, una vez que nadie
 *  declara que le falta contenido. */
const RETRY_WINDOW_MS = 1500;
/** Tope duro: ni con avisos encadenados se reintenta más que esto. */
const MAX_WAIT_MS = 10_000;

// ── «Todavía me falta contenido» ─────────────────────────────────────────
// Un listado que arranca vacío a propósito (porque las filas que recibió no
// sirven para el filtro de la URL y hay que pedirlas) hace inalcanzable la
// posición guardada: sin esto, la restauración se rendía por tiempo y la
// vuelta caía en 0 aunque las filas llegaran un segundo después.
//
// Va por el DOM y no por una suscripción: este mecanismo vive en el layout,
// ANTES del contenido, así que sus efectos corren primero y cualquier aviso
// registrado desde el listado llegaría tarde. La marca, en cambio, ya está
// puesta en el mismo pintado que estamos restaurando.
export const SCROLL_PENDING_ATTR = "data-scroll-pending";

/** Elige, entre las copias de un mismo enlace, la que de verdad se ve.
 *  El CRM pinta la lista móvil y el kanban a la vez (una oculta por CSS) y
 *  Órdenes hace lo mismo, así que el primero del DOM suele ser el invisible.
 *  Con varias visibles gana la más cercana al borde del panel, que tras
 *  restaurar el scroll es la tarjeta de la que se venía. */
export function pickVisibleLink(panel: HTMLElement, href: string): HTMLElement | null {
  const seen = panel.querySelectorAll<HTMLElement>(`a[href="${CSS.escape(href)}"]`);
  const visible = Array.from(seen).filter(link => link.getClientRects().length > 0);
  if (visible.length < 2) return visible[0] ?? null;
  const anchor = panel.getBoundingClientRect().top;
  const distance = (link: HTMLElement) => Math.abs(link.getBoundingClientRect().top - anchor);
  return visible.reduce((best, link) => (distance(link) < distance(best) ? link : best));
}

/** `onApplied` corre tras cada intento, también el primero: así quien llama
 *  puede repetir lo que dependa de que el contenido ya esté (devolver el foco
 *  a la tarjeta, por ejemplo) sin montar su propio bucle de reintentos. */
export function restoreScrollTop(panel: HTMLElement, top: number, onApplied?: () => void) {
  const apply = () => {
    const reachable = Math.min(top, Math.max(0, panel.scrollHeight - panel.clientHeight));
    if (panel.scrollTop !== reachable) panel.scrollTop = reachable;
    onApplied?.();
    return panel.scrollTop;
  };
  let applied = apply();
  if (Math.abs(applied - top) < 1) return;

  // Give a streamed list time to replace its loading fallback. A later SSE
  // refresh must never pull the operator back toward an obsolete position.
  const listeners = new AbortController();
  const observer = new MutationObserver(() => {
    // A focus change or a scrollbar drag may precede its queued scroll event.
    if (panel.scrollTop !== applied) return stop();
    applied = apply();
    if (Math.abs(applied - top) < 1) return stop();
    armDeadline();
  });
  // Mientras el contenido se declare pendiente no corre el plazo: lo que hay
  // en pantalla todavía no es la lista final. El tope duro sí corre desde el
  // principio, para no reintentar indefinidamente.
  let deadline: ReturnType<typeof setTimeout> | undefined;
  /** Arranca el plazo en cuanto el contenido deja de estar pendiente, y una
   *  sola vez: reiniciarlo en cada cambio del DOM dejaría a un listado que se
   *  refresca solo (SSE) reintentando para siempre. */
  const armDeadline = () => {
    if (deadline !== undefined) return;
    if (panel.querySelector(`[${SCROLL_PENDING_ATTR}]`)) return;
    deadline = setTimeout(stop, RETRY_WINDOW_MS);
  };
  armDeadline();
  const ceiling = setTimeout(stop, MAX_WAIT_MS);
  function stop() {
    clearTimeout(deadline);
    clearTimeout(ceiling);
    observer.disconnect();
    listeners.abort();
  }

  const options = { passive: true, signal: listeners.signal };
  panel.addEventListener("scroll", () => {
    if (panel.scrollTop !== applied) stop();
  }, options);
  for (const type of ["wheel", "touchstart", "keydown", "pointerdown"]) {
    panel.addEventListener(type, stop, options);
  }
  observer.observe(panel, { childList: true, subtree: true });
  return stop;
}
