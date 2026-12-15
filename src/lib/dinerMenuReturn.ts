// Caracteres de control (CR/LF, tabulador, NUL…): un destino que los lleve
// no es válido. En la cabecera `Location` Node los rechaza con un 500, y el
// parser de URL los quita en silencio; ninguna de las dos cosas es aceptable.
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

// Ruta + consulta + ancla normalizadas (codifica espacios y no ASCII), para
// que el destino validado sea siempre seguro como cabecera `Location`.
function normalizedPath(path: string) {
  const url = new URL(path, "https://mesapay.invalid");
  return `${url.pathname}${url.search}${url.hash}`;
}

// El destino de salida de la pantalla no modifica el retorno tras iniciar sesión.
export function dinerMenuReturn(slug: string, from?: string | null) {
  const root = `/t/${slug}`;
  if (!from || CONTROL_CHARS.test(from)) return root;
  const path = from.split(/[?#]/, 1)[0];
  return path === root || path === `${root}/menu` ? normalizedPath(from) : root;
}

/**
 * Enlace a entrar/registro que conserva el retorno: `from` (la carta con su
 * mesa) si es válido; si no, `callbackUrl` (p. ej. «Mi cuenta»), validado.
 */
export function dinerAuthHref(
  slug: string,
  page: "entrar" | "registro",
  from: string,
  callbackUrl?: string | null,
) {
  const href = `/t/${slug}/cuenta/${page}`;
  const menu = dinerMenuReturn(slug, from);
  if (menu !== `/t/${slug}`) return `${href}?${new URLSearchParams({ from: menu })}`;
  if (callbackUrl?.trim()) {
    return `${href}?${new URLSearchParams({ callbackUrl: dinerLoginReturn(slug, callbackUrl.trim()) })}`;
  }
  return href;
}

// El callback del login por contraseña puede apuntar a otras páginas del
// comercio, pero nunca debe aceptar una URL externa ni cambiar de restaurante.
export function dinerLoginReturn(slug: string, callback: string | null) {
  const root = `/t/${slug}`;
  const fallback = `${root}/cuenta`;
  if (!callback?.startsWith(root) || CONTROL_CHARS.test(callback)) return fallback;
  const path = callback.split(/[?#]/, 1)[0];
  if (path !== root && !path.startsWith(root + "/")) return fallback;
  if (!/^[/a-zA-Z0-9_.~-]+$/.test(path) || path.split("/").includes("..")) return fallback;
  return normalizedPath(callback);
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
