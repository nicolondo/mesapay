// El destino de salida de la pantalla no modifica el retorno tras iniciar sesión.
export function dinerMenuReturn(slug: string, from?: string | null) {
  const root = `/t/${slug}`;
  const path = from?.split(/[?#]/, 1)[0];
  return from && (path === root || path === `${root}/menu`) ? from : root;
}

export function dinerAuthHref(slug: string, page: "entrar" | "registro", from: string) {
  const href = `/t/${slug}/cuenta/${page}`;
  const menu = dinerMenuReturn(slug, from);
  return menu === `/t/${slug}` ? href : `${href}?${new URLSearchParams({ from: menu })}`;
}

// El callback del login por contraseña puede apuntar a otras páginas del
// comercio, pero nunca debe aceptar una URL externa ni cambiar de restaurante.
export function dinerLoginReturn(slug: string, callback: string | null) {
  const root = `/t/${slug}`;
  const fallback = `${root}/cuenta`;
  if (!callback?.startsWith(root)) return fallback;
  const path = callback.split(/[?#]/, 1)[0];
  if (path !== root && !path.startsWith(root + "/")) return fallback;
  if (!/^[/a-zA-Z0-9_.~-]+$/.test(path) || path.split("/").includes("..")) return fallback;
  return callback;
}

/** Tras iniciar sesión: destino validado o la carta del comercio (no «Mi cuenta»). */
export function dinerPostAuthReturn(slug: string, raw?: string | null) {
  const menu = `/t/${slug}/menu`;
  const cuenta = `/t/${slug}/cuenta`;
  if (!raw?.trim()) return menu;
  const dest = dinerLoginReturn(slug, raw.trim());
  if (dest === cuenta || dest.startsWith(`${cuenta}/`)) return menu;
  return dest;
}

/**
 * Parámetros de retorno de las pantallas de acceso del comensal:
 * - `from`: la carta (con su mesa) de la que salió; manda si viene.
 * - `callbackUrl`: otra página del comercio, p. ej. «Mi cuenta», cuando la
 *   pantalla de acceso se abrió desde ahí y no desde la carta.
 */
export type DinerAuthReturn = { from?: string | null; callbackUrl?: string | null };

/** Destino validado tras iniciar sesión, registrarse o canjear el enlace. */
export function dinerAuthDestination(slug: string, { from, callbackUrl }: DinerAuthReturn) {
  if (from?.trim()) return dinerPostAuthReturn(slug, from);
  if (callbackUrl?.trim()) return dinerLoginReturn(slug, callbackUrl.trim());
  return `/t/${slug}/menu`;
}

/**
 * Los mismos parámetros, ya validados, para propagarlos a otra URL (el
 * enlace del correo). Devuelve "" cuando el destino es la carta sin mesa.
 */
export function dinerAuthReturnQuery(slug: string, ret: DinerAuthReturn) {
  const dest = dinerAuthDestination(slug, ret);
  if (dest === `/t/${slug}/menu`) return "";
  const key = ret.from?.trim() ? "from" : "callbackUrl";
  return new URLSearchParams({ [key]: dest }).toString();
}
