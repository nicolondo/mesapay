import { z } from "zod";
import { CUSTOMER_NAME_MAX_LENGTH, normalizeCustomerName } from "./customerName";

/**
 * Validación del nombre del cliente para los cuerpos que lo ESCRIBEN (el
 * POS de caja, en la entrega siguiente).
 *
 * Vive aparte de `customerName.ts` para no arrastrar zod al bundle del
 * navegador: ese módulo lo importan los componentes de cliente que sólo
 * LEEN el nombre.
 *
 * El tope se aplica dos veces a propósito: `max()` rechaza un cuerpo
 * descaradamente largo (nadie teclea 500 caracteres en una caja: eso es
 * un script), y `normalizeCustomerName` recorta y colapsa lo que sí
 * puede llegar de un pegado. `null` = no hay nombre, que es exactamente
 * lo que guarda la columna.
 */
export const customerNameSchema = z
  .string()
  // Margen holgado sobre el tope: lo que pasa de acá no es un nombre.
  .max(CUSTOMER_NAME_MAX_LENGTH * 4)
  .nullish()
  .transform((value) => normalizeCustomerName(value));
