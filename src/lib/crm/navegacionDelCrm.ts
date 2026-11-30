/**
 * De qué tipo fue la última navegación CONFIRMADA dentro del área comercial.
 *
 * El listado necesita saberlo al montarse: una entrada a la que se llega por
 * TRAVESÍA (atrás, adelante, `history.go`) ya se había visitado, así que una
 * URL sin `origin` significa «Todos»; una entrada que nace de un PUSH (el
 * enlace del shell, un «Volver al pipeline» que empuja) no trae esa
 * información, y entonces la caché recupera el filtro que el comercial tenía.
 *
 * La señal pertenece a UNA navegación: la publica la navegación confirmada y
 * la sustituye la siguiente. Eso es lo que le faltaba a la versión anterior,
 * que marcaba la señal en el propio `popstate` y la consumía el montaje del
 * listado: un Atrás interrumpido por un clic antes de que el listado montara
 * dejaba la señal puesta, y el push siguiente se leía como travesía — se
 * perdía el filtro recordado.
 *
 * El estado vive en el módulo (una carga de la página, un único área
 * comercial) y lo alimenta `CrmNavegacion`, en el layout del área.
 */
export type TipoDeNavegacion = "push" | "travesia";

/**
 * Es travesía si lo que se confirma es EXACTAMENTE el destino al que iba un
 * `popstate` pendiente. Comparar el destino, y no un simple «hubo popstate»,
 * es lo que hace que un Atrás interrumpido no contamine: si el comercial pulsa
 * otra cosa antes de que confirme, lo que se confirma es otra URL.
 */
export function clasificarNavegacion(destinoDelPopstate: string | null, clave: string): TipoDeNavegacion {
  return destinoDelPopstate === clave ? "travesia" : "push";
}

/** Una carga completa de la página no es una travesía: nace sin historial
 *  propio y, además, sin caché del módulo que recuperar. */
let ultima: TipoDeNavegacion = "push";
let claveAnterior: string | null = null;
let destinoDelPopstate: string | null = null;

/** La clave de una URL: ruta y query, en el mismo formato que publica el
 *  componente (la query normalizada por `URLSearchParams`). */
export function claveDeNavegacion(href: string): string {
  const url = new URL(href);
  return `${url.pathname}?${url.searchParams.toString()}`;
}

/** Lo llama el manejador de `popstate`, antes de que el router confirme nada:
 *  en ese momento la URL del destino ya está puesta. */
export function marcarPopstate(destino: string): void {
  destinoDelPopstate = destino;
}

/** Lo llama el commit de la navegación: el destino pendiente valía para ésa. */
export function olvidarPopstate(): void {
  destinoDelPopstate = null;
}

/**
 * Publica la clasificación de la navegación que se está renderizando. Sólo
 * cuenta como navegación nueva si la ruta o la query cambian: así un
 * re-render cualquiera no sustituye la clasificación vigente.
 */
export function registrarNavegacion(clave: string): void {
  if (claveAnterior === clave) return;
  claveAnterior = clave;
  ultima = clasificarNavegacion(destinoDelPopstate, clave);
}

export function navegacionActual(): TipoDeNavegacion {
  return ultima;
}

/** Sólo para las pruebas. */
export function reiniciarNavegacion(): void {
  ultima = "push";
  claveAnterior = null;
  destinoDelPopstate = null;
}
