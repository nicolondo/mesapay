/** Anclas de /comparativa; el índice del encabezado apunta a ellas. */
export const SECCION = {
  contenido: "estudio",
  hallazgos: "fuentes-dicen",
  precios: "precios-publicados",
  ejemplos: "ejemplos-de-costo",
  comisiones: "comisiones-de-pago",
  matriz: "funcionalidades",
  metodologia: "metodologia",
  fuentes: "fuentes",
} as const;

/** Perfil de los ejemplos de costo. Enlace, no botón: funciona sin JavaScript. */
export const PERFIL_PARAM = "perfil";
/** Vista «solo lo acreditado» de la matriz. También por enlace. */
export const MATRIZ_PARAM = "matriz";

/**
 * Enlace del estudio conservando los dos parámetros. Cambiar de perfil no
 * puede tirar la vista de la matriz, ni al revés: el lector perdía su
 * selección en cada clic.
 */
export function enlace({ perfil, completa }: { perfil: string; completa: boolean }): string {
  const params = new URLSearchParams();
  params.set(PERFIL_PARAM, perfil);
  if (completa) params.set(MATRIZ_PARAM, "completa");
  return `?${params.toString()}`;
}
