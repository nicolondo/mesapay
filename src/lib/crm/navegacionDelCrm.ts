/**
 * ¿La entrada del historial que el listado está montando se alcanzó por
 * TRAVESÍA (atrás, adelante, `history.go`) o por un PUSH?
 *
 * El listado lo necesita: en una entrada ya visitada, una URL sin `origin`
 * significa «Todos»; en una entrada que nace de un push (el enlace del shell,
 * un «Volver al pipeline» que empuja) la ausencia de query es falta de
 * información, y entonces la caché recupera el filtro que el comercial tenía.
 *
 * El único estado es la RUTA a la que iba el último `popstate` sin atender, y
 * las escrituras son todas desde manejadores de evento o desde un commit —
 * nunca desde un render, así que un render que React descarte no deja rastro:
 *
 *  - `popstate` (en captura) apunta la ruta del destino. El listener es de
 *    MÓDULO y no se retira nunca: al entrar en Admin, el layout comercial se
 *    desmonta y el `popstate` de regreso llegaría sin nadie escuchando.
 *  - un clic en un enlace la CADUCA: ese clic va a empujar una entrada nueva,
 *    así que el Atrás anterior quedó superado. Es lo que distingue «Atrás
 *    interrumpido y clic en el shell» (push) de «Atrás de verdad» (travesía),
 *    que llegan los dos a la misma ruta y no se pueden separar comparando
 *    URLs.
 *  - el montaje del listado la caduca cuando ya la ha leído.
 *
 * Se compara la RUTA del destino con la ruta de la pantalla que pregunta, y
 * nunca con `window.location`: durante un `popstate` el router puede dejar un
 * instante la URL de la pantalla anterior —medido en Chromium: tras el
 * `popstate` a `/comercial/crm` hay un `replaceState` suyo a `/comercial/hoy`
 * y vuelta—, y si el listado monta en ese hueco, leer la URL viva convierte
 * una travesía real en push.
 */

/** La ruta de una URL, sin query ni hash. */
export function rutaDeNavegacion(href: string): string {
  return new URL(href, "http://local.test").pathname;
}

/** PURA: ¿el `popstate` pendiente iba a esta pantalla? */
export function esTravesia(rutaPendiente: string | null, rutaDeLaPantalla: string): boolean {
  return rutaPendiente !== null && rutaPendiente === rutaDeLaPantalla;
}

let rutaPendiente: string | null = null;

if (typeof window !== "undefined") {
  window.addEventListener("popstate", () => {
    rutaPendiente = rutaDeNavegacion(window.location.href);
  }, true);
  window.addEventListener("click", evento => caducarSiFueUnEnlace(evento.target), true);
}

/**
 * Un clic en un enlace va a empujar una entrada nueva: el `popstate` anterior
 * quedó superado y su marca caduca. Recibe el objetivo del clic (se separa del
 * listener para poder probarla sin DOM).
 */
export function caducarSiFueUnEnlace(objetivo: EventTarget | null): void {
  // Por pato, no por `instanceof Element`: así se puede probar sin DOM.
  const closest = (objetivo as { closest?: (selector: string) => unknown } | null)?.closest;
  if (typeof closest !== "function") return;
  if (closest.call(objetivo, "a[href]")) rutaPendiente = null;
}

/** LECTURA (no escribe nada): la usa el listado en su primer render, con su
 *  propia ruta. */
export function llegamosPorTravesiaA(rutaDeLaPantalla: string): boolean {
  return esTravesia(rutaPendiente, rutaDeLaPantalla);
}

/** Lo llama el commit del listado al montarse: ya la atendió. */
export function caducarDestinoPendiente(): void {
  rutaPendiente = null;
}

/** Sólo para las pruebas. */
export function marcarPopstate(ruta: string): void {
  rutaPendiente = ruta;
}
export function rutaPendienteDelPopstate(): string | null {
  return rutaPendiente;
}
