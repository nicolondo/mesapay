/**
 * Tipos del «Estudio de costos y funcionalidades de la competencia».
 *
 * `estudio.json` lo genera `scripts/build-competencia.mjs` a partir de los
 * CSV de `fuentes/`. Es la ÚNICA fuente de cifras: la página pública
 * (/comparativa) y el PDF leen de acá y nada más. No hay cifras de
 * competidores en el JSX ni en `messages/*.json`.
 *
 * Idioma: la interfaz (títulos, etiquetas, leyenda, metodología) va por
 * next-intl en es/en/pt. Los textos que este archivo tipa —evidencia, citas
 * textuales, desgloses, motivos, nombres de plan— son el registro de lo que
 * decía cada fuente y se publican en el idioma del estudio (español),
 * marcados con `lang="es"` en la página. Traducirlos sería reescribir la
 * evidencia.
 */

/** Valor de una celda de la matriz. `no_verificado` = ninguna fuente lo afirma ni lo niega. */
export type Valor = "si" | "parcial" | "no" | "no_verificado";

/** Grupo de proveedor: POS/gestión, carta QR en mesa, o capa de cobro. */
export type Grupo = "pos" | "qr" | "pagos";

/** `referencia` = no opera en Colombia; sólo va en el anexo del PDF. */
export type Clasificacion = "directo" | "parcial" | "referencia";

export type Disponibilidad = "si" | "no" | "parcial" | "no_verificado";

export type PerfilId = string;

export type Perfil = {
  id: PerfilId;
  sedes: number;
  mesas: number;
  cajas: number;
  meseros: number;
  usuarios: number;
  kds: number;
  /** Ventas mensuales supuestas, en pesos. */
  ventasMesCop: number;
  transaccionesMes: number;
  porcentajeDigital: number;
};

export type FuncionalidadTipo = "enum" | "texto";

export type Funcionalidad = {
  id: string;
  nombre: string;
  /** `texto` = celda descriptiva (G10..G13), no un sí/no. */
  tipo: FuncionalidadTipo;
};

export type Bloque = {
  id: string;
  nombre: string;
  funcionalidades: Funcionalidad[];
};

export type Celda = {
  /** En celdas `texto` trae la descripción publicada por la fuente. */
  valor: string;
  evidencia: string;
  url: string | null;
  fecha: string | null;
};

export type Plan = {
  plan: string;
  pais: string;
  /** Pesos. `null` cuando el proveedor no publica la tarifa. */
  precio: number | null;
  moneda: string;
  precioCopEquiv: number | null;
  tasaUsada: string;
  periodo: string;
  descuentoAnual: string;
  unidad: string;
  incluye: string;
  limites: string;
  costosAparte: string;
  permanenciaPrueba: string;
  ivaIncluido: string;
  citaTextual: string;
  url: string | null;
  fecha: string | null;
  nivelFuente: "primaria" | "secundaria";
  notas: string;
};

export type Costo = {
  calculable: boolean;
  /** Pesos/mes. `null` cuando falta un componente obligatorio del perfil. */
  total: number | null;
  /** Piso verificable cuando el total no se puede cerrar («desde $X»). */
  cota: number | null;
  software: number | null;
  documentos: number | null;
  /** Cobro variable: % sobre ventas del software, o comisión del procesador. */
  variable: number | null;
  hardware: number | null;
  ivaEstado: string;
  plan: string;
  desglose: string;
  supuestos: string;
  motivoNoCalculable: string;
  url: string | null;
  fecha: string | null;
};

export type Competidor = {
  id: string;
  nombre: string;
  razonSocial: string;
  grupo: Grupo;
  clasificacion: Clasificacion;
  operaColombia: Disponibilidad;
  operaMexico: Disponibilidad;
  paisOrigen: string;
  paisesOperacion: string;
  segmento: string;
  /** Su propio mensaje de portada, textual. Sólo se usa en el anexo del PDF. */
  mensajePrincipal: string;
  urlOficial: string | null;
  fuentesFicha: string[];
  fechaConsulta: string | null;
  planes: Plan[];
  costos: Record<PerfilId, Costo>;
  funcionalidades: Record<string, Celda>;
};

export type FilaComision = {
  canal: string;
  medio: string;
  /** Texto, no número: varias filas traen rango o promedio ponderado. */
  tasa: string;
  fijo: string;
  monedaFija: string;
  iva: string;
  plazoAbono: string;
  retenciones: string;
  citaTextual: string;
  url: string | null;
  fecha: string | null;
  nivelFuente: "primaria" | "secundaria";
  notas: string;
};

export type ProveedorComision = {
  competidorId: string;
  proveedor: string;
  grupo: Grupo | null;
  filas: FilaComision[];
  costos: Record<PerfilId, Costo>;
};

export type RangoCosto = {
  calculables: number;
  noCalculables: number;
  min: number | null;
  max: number | null;
  /** Mínimo contando también las cotas «desde $X». */
  minConCotas: number | null;
};

export type ConteoCeldas = {
  total: number;
  si: number;
  parcial: number;
  no: number;
  no_verificado: number;
};

export type CoberturaBloque = {
  bloque: string;
  funcionalidades: number;
  porGrupo: Record<Grupo, { competidores: number; celdas: number; si: number }>;
  mesapaySi: number;
};

export type BrechaPortada = {
  competidorId: string;
  nombre: string;
  perfil: PerfilId;
  /** Plan publicado más barato, en pesos. */
  portada: number;
  /** Costo o piso verificable del mismo proveedor en ese perfil. */
  piso: number;
  veces: number;
  calculable: boolean;
  plan: string;
  motivo: string;
  url: string | null;
};

export type Resumen = {
  competidoresIncluidos: number;
  competidoresWeb: number;
  competidoresReferencia: number;
  descartados: number;
  celdasWeb: ConteoCeldas;
  celdasTodas: ConteoCeldas;
  mesapay: { si: number; parcial: number; no: number; total: number };
  coberturaBloques: CoberturaBloque[];
  costosPorPerfil: Record<PerfilId, { software: RangoCosto; pagos: RangoCosto }>;
  brechaPortada: BrechaPortada | null;
};

export type Tasa = {
  clave: string;
  valor: number;
  url: string | null;
  fecha: string | null;
};

export type Fuente = {
  url: string;
  fecha: string | null;
  usos: number;
};

export type Estudio = {
  version: 1;
  /**
   * `false` mientras la investigación esté en verificación: la página sale
   * con `noindex` y su aviso, y el PDF con la marca de BORRADOR.
   */
  verificado: boolean;
  fechaCorte: string;
  tasas: Tasa[];
  perfiles: Perfil[];
  bloques: Bloque[];
  competidores: Competidor[];
  mesapay: {
    funcionalidades: Record<string, { valor: Valor; nota: string }>;
    /** Los tiene sólo el dueño; mientras sea `null` no se publica cifra. */
    precios: null | { plan: string; precio: number; moneda: string; unidad: string }[];
    comisionPagos: null | { medio: string; tasa: string; fijo: string; iva: string }[];
  };
  comisiones: {
    proveedores: ProveedorComision[];
    excluidas: { proveedor: string; motivo: string }[];
  };
  /** Ids de los temas abiertos; el texto vive en `comparativa.pendientes.<id>`. */
  pendientes: string[];
  descartados: { nombre: string; motivo: string }[];
  resumen: Resumen;
  fuentes: Fuente[];
};
