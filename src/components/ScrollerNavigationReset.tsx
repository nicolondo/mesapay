"use client";

import { useLayoutEffect, useRef } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { onContentReady, pickVisibleLink, restoreScrollTop, type ScrollEntry } from "./scrollerHistory";

/** Devuelve el foco sin pintar el anillo cuando la vuelta no fue con el
 *  teclado: el recuadro de `:focus-visible` sobre la tarjeta (WebKit lo dibuja
 *  con el dedo) es ruido que nadie pidió. Con teclado sí tiene que verse.
 *  El atributo se quita al soltar el foco o en cuanto se toca una tecla, así
 *  que el mismo enlace vuelve a marcarse si después se navega tecleando. */
function focusWithoutStealingTheRing(target: HTMLElement, input: "pointer" | "keyboard") {
  if (input !== "keyboard") {
    target.setAttribute("data-mp-focus-silent", "");
    const clear = () => {
      target.removeAttribute("data-mp-focus-silent");
      target.removeEventListener("blur", clear);
      window.removeEventListener("keydown", clear, true);
    };
    target.addEventListener("blur", clear);
    window.addEventListener("keydown", clear, true);
  }
  target.focus({ preventScroll: true });
}

/** Un enlace a otra ruta abre arriba. Atrás y Adelante restauran la posición
 * de esa entrada del historial. Cambiar sólo la query conserva el scroll. */
export function ScrollerNavigationReset({ scrollerId }: { scrollerId: string }) {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const entries = useRef(new Map<string, ScrollEntry>());
  const current = useRef<ScrollEntry | null>(null);
  const popped = useRef<string | null>(null);
  const clicked = useRef<HTMLAnchorElement | null>(null);

  // Con qué se está manejando la pantalla ahora mismo. El foco que devolvemos
  // al volver sólo debe dibujar su anillo si se navega con el teclado: con el
  // dedo o el ratón, WebKit pinta un recuadro sobre la tarjeta que nadie pidió.
  const input = useRef<"pointer" | "keyboard">("pointer");

  useLayoutEffect(() => {
    const onPop = () => {
      popped.current = location.href;
      clicked.current = null;
    };
    const byKeyboard = () => { input.current = "keyboard"; };
    const byPointer = () => { input.current = "pointer"; };
    window.addEventListener("popstate", onPop, true);
    window.addEventListener("keydown", byKeyboard, true);
    window.addEventListener("pointerdown", byPointer, true);
    window.addEventListener("touchstart", byPointer, { capture: true, passive: true });
    return () => {
      window.removeEventListener("popstate", onPop, true);
      window.removeEventListener("keydown", byKeyboard, true);
      window.removeEventListener("pointerdown", byPointer, true);
      window.removeEventListener("touchstart", byPointer, true);
    };
  }, []);

  useLayoutEffect(() => {
    const panel = document.getElementById(scrollerId);
    if (!panel) return;
    const href = location.pathname + location.search;
    const previous = current.current;
    const samePath = previous?.href.split("?")[0] === pathname;
    const restoring = popped.current === location.href;
    const token = history.state?.mpScrollId;
    const saved = restoring ? entries.current.get(token) : undefined;
    const exact = saved?.href === href ? saved : undefined;
    // Next can replace the token during a refresh. Recover the latest offset
    // for the exact URL, but only trust navigation provenance from a token.
    const fallback = restoring && !token
      ? Array.from(entries.current.values()).reverse().find(candidate => candidate.href === href)
      : undefined;
    const from = clicked.current?.href === location.href ? previous?.href.split("?")[0] : null;
    const entry = exact ?? {
      href, from: from ?? null, top: fallback?.top ?? (samePath ? panel.scrollTop : 0),
    };
    const id = exact ? token : Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
    const registry = entries.current;
    registry.delete(id);
    registry.set(id, entry);
    if (registry.size > 30) registry.delete(registry.keys().next().value!);
    current.current = entry;
    clicked.current = null;
    popped.current = null;

    const markEntry = () => history.replaceState({
      ...history.state, mpScrollId: id, mpScrollFrom: entry.from,
    }, "");
    markEntry();
    // Al volver, el foco queda en el <body>: se lo devolvemos al enlace por el
    // que se salió, sin mover el scroll que acabamos de restaurar. Sólo si
    // nadie más lo tiene ya (al enfocarlo deja de estar libre, así que no se
    // repite ni le quita el foco a nadie). Va enganchado a los intentos de
    // restauración porque la tarjeta puede no estar todavía en el DOM: un
    // listado que arranca vacío la pinta cuando llegan sus filas.
    const link = restoring ? exact?.link : undefined;
    // Se reintenta unos fotogramas: justo al volver, el foco sigue en el
    // enlace por el que se salió —que se está desmontando— y la tarjeta puede
    // no estar aún en el DOM. En cuanto el foco queda libre y la tarjeta
    // existe, se le da; si alguien lo toma antes, se deja en paz.
    let attempts = 0;
    let frame = 0;
    const focusLeftLink = () => {
      if (!link) return;
      const active = document.activeElement;
      // El propio scroller cuenta como «nadie»: algunos shells lo enfocan al
      // navegar (el del operador lo hace) y eso no es que alguien haya
      // elegido dónde estar.
      if (active === null || active === document.body || active === panel) {
        const target = pickVisibleLink(panel, link);
        if (target) return focusWithoutStealingTheRing(target, input.current);
      }
      if (attempts++ < 10) frame = requestAnimationFrame(focusLeftLink);
    };
    const settle = () => { attempts = 0; focusLeftLink(); };
    let stop = previous && (restoring || !samePath)
      ? restoreScrollTop(panel, entry.top, settle)
      : undefined;
    focusLeftLink();
    // Una pantalla que arrancó sin su contenido avisa al tenerlo: se intenta
    // otra vez con la posición de esta entrada. Es un intento nuevo, con el
    // plazo normal; el del intento anterior no se alarga.
    const forget = restoring && exact
      ? onContentReady(() => {
          stop?.();
          stop = restoreScrollTop(panel, entry.top, settle);
          settle();
        })
      : undefined;
    const onScroll = () => { entry.top = panel.scrollTop; };
    // Save while the outgoing list still owns the panel. After the route
    // commit the shorter detail may already have clamped scrollTop to zero.
    const onClick = (event: MouseEvent) => {
      clicked.current = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (clicked.current) {
        popped.current = null;
        entry.link = clicked.current.getAttribute("href") ?? undefined;
        // La URL puede haber cambiado sin navegar (un filtro que sólo reescribe
        // la query): se guarda la de AHORA, que es la que tendrá esta entrada.
        entry.href = location.pathname + location.search;
        onScroll();
        // A router refresh can replace custom history state.
        if (history.state?.mpScrollId !== id) markEntry();
      }
    };
    panel.addEventListener("scroll", onScroll);
    document.addEventListener("click", onClick, true);
    return () => {
      cancelAnimationFrame(frame);
      forget?.();
      stop?.();
      panel.removeEventListener("scroll", onScroll);
      document.removeEventListener("click", onClick, true);
    };
  }, [pathname, search, scrollerId]);

  return null;
}
