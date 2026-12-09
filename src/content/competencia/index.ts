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
  Capa,
  Competidor,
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
export const COMPARATIVA_FUENTES_PATH = "/comparativa/fuentes";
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

/** Competidores que van en la página pública (`en_web` del conjunto publicable). */
export function competidoresWeb(): Competidor[] {
  return [...ESTUDIO.competidores.filter((c) => c.enWeb)].sort((a, b) =>
    a.nombre.localeCompare(b.nombre, "es"),
  );
}

/** Fichas que no van en la comparación colombiana: sólo en el anexo del PDF. */
export function competidoresReferencia(): Competidor[] {
  return [...ESTUDIO.competidores.filter((c) => !c.enWeb)].sort((a, b) =>
    a.nombre.localeCompare(b.nombre, "es"),
  );
}

/** Proveedores de software (POS y carta QR): su costo es la capa de software. */
export function competidoresSoftware(lista = competidoresWeb()): Competidor[] {
  return lista.filter((c) => c.grupo !== "pagos");
}

/** Proveedores de la capa de cobro: su costo son comisiones, no software. */
export function competidoresPagos(lista = competidoresWeb()): Competidor[] {
  return lista.filter((c) => c.grupo === "pagos");
}

/**
 * Ejemplos de costo recurrente de un perfil, por capa de servicio. Se ordenan
 * por nombre, nunca por monto: el estudio no publica un ranking de precios
 * y dos ejemplos con supuestos distintos no son comparables entre sí.
 */
export function ejemplosDeCosto(perfil: PerfilId, capa: Capa) {
  return competidoresWeb()
    .map((c) => ({ competidor: c, costo: c.costos[perfil] }))
    .filter((x) => x.costo?.esEjemplo && x.costo.capa === capa)
    .sort((a, b) => a.competidor.nombre.localeCompare(b.competidor.nombre, "es"));
}

/** Competidores sin cifra publicable en ese perfil, con su motivo. */
export function sinCifra(perfil: PerfilId) {
  return competidoresWeb()
    .map((c) => ({ competidor: c, costo: c.costos[perfil] }))
    .filter((x) => x.costo && !x.costo.esEjemplo)
    .sort((a, b) => a.competidor.nombre.localeCompare(b.competidor.nombre, "es"));
}

/**
 * Las fuentes de un dato que no son la principal: la adicional y las que
 * `fuentesPorCampo` asocia a un campo concreto, sin repetir. Perder una es
 * perder la condición que sostiene el dato —el cupo de terminales de
 * Alegra vive en su manual, no en el tarifario—, así que la web las
 * imprime todas, igual que el PDF.
 */
export function fuentesExtra(
  x: { url: string | null; urlAdicional?: string | null; fuentesPorCampo?: Record<string, string> },
  omitir: string[] = [],
): string[] {
  const vistas = new Set<string>([x.url ?? ""]);
  const fuera: string[] = [];
  const candidatas = [
    x.urlAdicional ?? null,
    ...Object.entries(x.fuentesPorCampo ?? {})
      .filter(([campo]) => !omitir.includes(campo))
      .map(([, u]) => u),
  ];
  for (const u of candidatas) {
    if (!u || vistas.has(u)) continue;
    vistas.add(u);
    fuera.push(u);
  }
  return fuera;
}

/** Dominio de una URL, para citar la fuente sin pegar el enlace entero. */
export function dominio(url: string | null): string {
  if (!url) return "";
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

/** Observaciones del reporte regulatorio, agrupadas por tipo de entidad. */
export function reportesComision(tipo: "reporte de banco" | "reporte de agregador") {
  return ESTUDIO.comisiones.reportes.filter((r) => r.tipo === tipo);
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

/** ¿Este competidor entra en la matriz destacada? */
export function esDestacado(id: string): boolean {
  return ESTUDIO.resumen.destacada.competidores.includes(id);
}

/** ¿Esta funcionalidad entra en la matriz destacada? */
export function esPrioritaria(id: string): boolean {
  return ESTUDIO.resumen.destacada.funcionalidades.includes(id);
}

/** Número de referencia de una URL en el anexo de fuentes. */
export function refFuente(url: string | null): number | null {
  if (!url) return null;
  return ESTUDIO.fuentes.find((f) => f.url === url)?.ref ?? null;
}

/** Las ofertas de un competidor que se venden en Colombia. */
export function planesColombia(c: Competidor) {
  return c.planes.filter((p) => p.enWeb);
}

/** Tarifas de procesamiento de un proveedor, ofrecidas en Colombia. */
export function tarifasColombia(p: ProveedorComision) {
  return p.filas.filter((f) => f.enWeb && !f.esCargoSoftware);
}

/** Cargos del propio software sobre la venta (no los cobra el procesador). */
export function cargosSoftware(competidorId: string) {
  return (comisionesDe(competidorId)?.filas ?? []).filter((f) => f.enWeb && f.esCargoSoftware);
}

export function bloque(id: string): Bloque | undefined {
  return ESTUDIO.bloques.find((b) => b.id === id);
}

/**
 * Importe con su moneda. `formatMoney` usa Intl, que sólo acepta códigos ISO
 * 4217: la UF chilena de una tarifa de referencia lo haría reventar, así que
 * cuando el código no es ISO se imprime el número y el código tal cual.
 */
export function montoConMoneda(
  valor: number,
  moneda: string,
  fmt: { money: (cents: number, currency: string) => string; number: (v: number) => string },
): string {
  const codigo = moneda.trim().toUpperCase();
  if (/^[A-Z]{3}$/.test(codigo)) {
    try {
      return `${fmt.money(copToCents(valor), codigo)} ${codigo}`;
    } catch {
      /* código de tres letras que Intl no conoce: se cae al número suelto */
    }
  }
  return `${fmt.number(valor)}${codigo ? ` ${codigo}` : ""}`;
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
