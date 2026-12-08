/**
 * Lectura del estudio de competencia. Todo lo que la página y el PDF
 * necesitan saber sale de acá; nadie importa `estudio.json` directamente.
 *
 * Para regenerarlo tras reemplazar un CSV de `fuentes/`:
 *   node scripts/build-competencia.mjs
 */
import datos from "./estudio.json";
import type {
  Bloque,
  Competidor,
  Costo,
  Estudio,
  Grupo,
  PerfilId,
  ProveedorComision,
  Valor,
} from "./types";

export type * from "./types";

export const ESTUDIO = datos as unknown as Estudio;

/** Ruta pública de la página y del PDF. */
export const COMPARATIVA_PATH = "/comparativa";
export const COMPARATIVA_PDF_PATH = "/comparativa/MESAPAY-estudio-competencia-2026-12.pdf";

/** Correo al que se reportan datos desactualizados. */
export const COMPARATIVA_CONTACT_EMAIL = "info@mesapay.co";

/** Orden de los valores en la leyenda. */
export const VALORES: readonly Valor[] = ["si", "parcial", "no", "no_verificado"];

/** Glifo de cada valor: la matriz no se puede leer sólo por color. */
export const GLIFO: Record<Valor, string> = {
  si: "●",
  parcial: "◐",
  no: "○",
  no_verificado: "–",
};

/** Perfil por defecto de la página (el pequeño) y validación del `?perfil=`. */
export function perfilIds(): PerfilId[] {
  return ESTUDIO.perfiles.map((p) => p.id);
}

export function resolvePerfil(value: string | string[] | undefined): PerfilId {
  const ids = perfilIds();
  const first = Array.isArray(value) ? value[0] : value;
  return first && ids.includes(first) ? first : ids[0];
}

/** Competidores que van en la página pública: los que operan en Colombia. */
export function competidoresWeb(): Competidor[] {
  return ESTUDIO.competidores.filter((c) => c.clasificacion !== "referencia");
}

/** Competidores de referencia internacional: sólo en el anexo del PDF. */
export function competidoresReferencia(): Competidor[] {
  return ESTUDIO.competidores.filter((c) => c.clasificacion === "referencia");
}

/** Proveedores de software (POS y carta QR): su costo es la capa de software. */
export function competidoresSoftware(lista = competidoresWeb()): Competidor[] {
  return lista.filter((c) => c.grupo !== "pagos");
}

/** Proveedores de la capa de cobro: su costo son comisiones, no software. */
export function competidoresPagos(lista = competidoresWeb()): Competidor[] {
  return lista.filter((c) => c.grupo === "pagos");
}

/** Plan publicado más barato, en pesos. `null` si no publica tarifas. */
export function precioPortada(c: Competidor): number | null {
  const precios = c.planes
    .map((p) => p.precioCopEquiv ?? p.precio)
    .filter((v): v is number => typeof v === "number" && v > 0);
  return precios.length ? Math.min(...precios) : null;
}

/**
 * Cifra con la que se ordena y se muestra un costo: el total cuando está
 * cerrado, la cota («desde $X») cuando no. `null` si no hay ninguna de las dos.
 */
export function cifraCosto(costo: Costo | undefined): number | null {
  if (!costo) return null;
  if (costo.calculable && costo.total !== null) return costo.total;
  return costo.cota;
}

/** Ordena por costo ascendente; lo que no tiene cifra va al final. */
export function porCosto(perfil: PerfilId) {
  return (a: Competidor, b: Competidor) => {
    const ca = cifraCosto(a.costos[perfil]);
    const cb = cifraCosto(b.costos[perfil]);
    if (ca === null && cb === null) return a.nombre.localeCompare(b.nombre, "es");
    if (ca === null) return 1;
    if (cb === null) return -1;
    return ca - cb;
  };
}

/** Comisiones de un competidor (las del grupo de cobro y las variables de software). */
export function comisionesDe(competidorId: string): ProveedorComision | undefined {
  return ESTUDIO.comisiones.proveedores.find((p) => p.competidorId === competidorId);
}

/** Proveedores de cobro que se publican en la página (grupo `pagos`). */
export function comisionesPagos(): ProveedorComision[] {
  const web = new Set(competidoresWeb().map((c) => c.id));
  return ESTUDIO.comisiones.proveedores.filter(
    (p) => p.grupo === "pagos" && web.has(p.competidorId),
  );
}

export function bloque(id: string): Bloque | undefined {
  return ESTUDIO.bloques.find((b) => b.id === id);
}

/** Pesos → centavos, que es lo que recibe `formatMoney`. */
export function copToCents(pesos: number): number {
  return Math.round(pesos * 100);
}

/** Celdas `enum` de un bloque (las `texto` se muestran aparte). */
export function celdasEnum(b: Bloque) {
  return b.funcionalidades.filter((f) => f.tipo === "enum");
}

export function celdasTexto(b: Bloque) {
  return b.funcionalidades.filter((f) => f.tipo === "texto");
}

export type { Grupo };
