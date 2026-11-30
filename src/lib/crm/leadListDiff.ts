/**
 * ¿Cambió algo de la lista de leads que el pipeline tiene en pantalla?
 *
 * La revalidación silenciosa sólo cambia el estado cuando hay diferencias, para
 * no repintar la lista (y arriesgar el scroll) por gusto. Antes comparaba sólo
 * `id`, `stage` y `lastActivityAt`, y eso dejaba fuera casi todo lo que pinta
 * la tarjeta: editar el teléfono del contacto principal no mueve ninguno de los
 * tres, así que el dato nuevo llegaba de la API y se tiraba a la basura.
 *
 * Se comparan los leads ENTEROS, para no tener que mantener a mano una lista de
 * campos que se queda corta en cuanto la tarjeta crece (le pasó con el origen
 * de #665). Las claves se ordenan porque el `select` del server y el de la API
 * no las emiten en el mismo orden, y eso no es un cambio.
 */
export function leadListChanged(previous: readonly unknown[], next: readonly unknown[]): boolean {
  return canonical(previous) !== canonical(next);
}

function canonical(value: unknown): string {
  // JSON.stringify aplica toJSON() ANTES del replacer, así que las fechas ya
  // llegan acá como texto ISO: un Date del server y su string de la API dan lo
  // mismo.
  return JSON.stringify(value, (_key, entry) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : entry);
}
