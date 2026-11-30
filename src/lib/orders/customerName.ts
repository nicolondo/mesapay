// EL NOMBRE CON EL QUE SE LLAMA AL CLIENTE — contrato único.
//
// Lo escribe un cajero con gente en la fila, y termina en sitios que no
// perdonan: el titular de una tarjeta de cocina, la línea GIGANTE de una
// comanda de 58 mm y el CSV que abre un contador. Sin un contrato, un
// pegado con saltos de línea parte la tarjeta en tres y un nombre de
// cincuenta caracteres empuja el precio fuera del papel.
//
// Reglas, en un solo sitio para que la escritura (la validación del
// servidor) y la lectura (todas las pantallas) no puedan discrepar:
//
//   · Todo espacio en blanco —incluidos saltos de línea y tabulaciones—
//     colapsa a UN espacio. Una comanda es de una línea.
//   · Se recortan los extremos.
//   · Tope de 40 caracteres: entran «María Fernanda Restrepo Villegas»
//     y cualquier nombre real, y no entra un párrafo.
//   · Vacío ⇒ null, que es como el resto del código dice «no hay nombre».
//
// Módulo PURO: lo importan el servidor, los componentes de cliente y los
// dos caminos de impresión.

/**
 * Tope de caracteres. 40 es lo que cabe en la línea gigante de una
 * comanda de 80 mm a doble ancho con margen, y sobra para cualquier
 * nombre de pila con apellido. Se cuenta en PUNTOS DE CÓDIGO, no en
 * unidades UTF-16 (ver `truncateByCodePoints`).
 */
export const CUSTOMER_NAME_MAX_LENGTH = 40;

/**
 * Fuera los caracteres de CONTROL que no son espacio en blanco: C0
 * (incluido el NUL), DEL y C1.
 *
 * El NUL no es un capricho: PostgreSQL rechaza `\u0000` dentro de un
 * `text` con el error 22021 («unsupported Unicode escape sequence»), así
 * que un pegado con un byte cero tumbaría el guardado entero. Los otros
 * controles no se ven pero ensucian la comanda y el CSV.
 *
 * Los de control que SEPARAN (TAB, LF, VT, FF, CR — U+0009 a U+000D) NO
 * se borran acá: los colapsa a un espacio el paso siguiente. Borrarlos
 * pegaría dos palabras («Laura\u000BGómez» → «LauraGómez»), que es
 * justo lo que no queremos de un pegado.
 */
const CONTROL_CHARS = /[\u0000-\u0008\u000E-\u001F\u007F-\u009F]/g;

/**
 * Corta a `max` PUNTOS DE CÓDIGO.
 *
 * `String.prototype.slice` corta por unidades UTF-16, así que «39 letras
 * + un emoji» quedaba partido por la mitad del par sustituto: una cadena
 * con medio carácter que Prisma no puede persistir.
 *
 * Se cuenta por puntos de código y no por GRAFEMAS (`Intl.Segmenter`)
 * a propósito: el piso de navegadores de MESAPAY incluye el Firefox 107
 * del datáfono Sunmi, que no lo trae, y no queremos que el servidor y la
 * pantalla corten distinto el mismo nombre. Un emoji compuesto podría
 * partirse en sus piezas, que es feo pero es UTF-8 válido y no rompe
 * nada; un par sustituto partido sí rompía.
 */
export function truncateByCodePoints(value: string, max: number): string {
  const points = Array.from(value);
  return points.length <= max ? value : points.slice(0, max).join("");
}

/**
 * El tope MIENTRAS SE ESCRIBE, para el campo del nombre.
 *
 * `maxLength` del input cuenta unidades UTF-16, así que con caracteres
 * suplementarios (emoji, alfabetos fuera del BMP) frenaba antes que el
 * servidor y había nombres válidos que no se podían teclear. Acá se
 * cuenta igual que al persistir, y sólo se recorta: normalizar en cada
 * tecla se comería el espacio entre dos palabras.
 */
export function limitCustomerNameInput(raw: string): string {
  return truncateByCodePoints(raw, CUSTOMER_NAME_MAX_LENGTH);
}

/**
 * Normaliza lo que escribió el cajero. Devuelve `null` cuando no queda
 * nada útil — nunca una cadena vacía, para que `??` funcione.
 */
export function normalizeCustomerName(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  // 1 · fuera los controles invisibles (NUL incluido).
  // 2 · \s cubre espacio, tabulación, salto de línea, retorno de carro y
  //     los espacios Unicode raros que llegan de un copiar y pegar.
  const collapsed = raw.replace(CONTROL_CHARS, "").replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  return truncateByCodePoints(collapsed, CUSTOMER_NAME_MAX_LENGTH);
}
