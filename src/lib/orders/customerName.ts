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
 * nombre de pila con apellido.
 */
export const CUSTOMER_NAME_MAX_LENGTH = 40;

/**
 * Normaliza lo que escribió el cajero. Devuelve `null` cuando no queda
 * nada útil — nunca una cadena vacía, para que `??` funcione.
 */
export function normalizeCustomerName(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  // \s cubre espacio, tabulación, salto de línea, retorno de carro y los
  // espacios Unicode raros que llegan de un copiar y pegar.
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  return collapsed.slice(0, CUSTOMER_NAME_MAX_LENGTH);
}
