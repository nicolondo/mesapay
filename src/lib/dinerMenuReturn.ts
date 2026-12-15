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
