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
  /** Entra en la matriz destacada. La lista vive en `taxonomia.csv`. */
  prioritaria: boolean;
};

export type Bloque = {
  id: string;
  nombre: string;
  funcionalidades: Funcionalidad[];
};

export type Celda = {
  /** En celdas `texto` trae la descripción publicada por la fuente. */
  valor: string;
  /** Alcance del valor, sea `si`, `parcial` o `no`: desde qué plan, vía quién, con qué límite. */
  alcance: string;
  evidencia: string;
  /** Literal de la fuente. Sólo esto se publica entrecomillado. */
  citaTextual: string;
  url: string | null;
  urlAdicional: string | null;
  /** Páginas consultadas para decidir la celda; no acreditan el valor. */
  fuentesConsultadas: string[];
  /** URL por campo de la celda; la clave puede decir cómo se leyó. */
  fuentesPorCampo: Record<string, string>;
  fecha: string | null;
  /** Fecha de revisión de la celda, también en las no verificadas. */
  fechaRevision: string | null;
};

export type Plan = {
  plan: string;
  pais: string;
  /** La oferta se vende en Colombia: decide si entra en la comparación. */
  enWeb: boolean;
  /** Pesos. `null` cuando el proveedor no publica la tarifa. */
  precio: number | null;
  /** Lo que decía la celda cuando no hay cifra («no verificado»). */
  precioTexto: string;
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
  urlAdicional: string | null;
  fecha: string | null;
  nivelFuente: "primaria" | "secundaria";
  notas: string;
  /** `confirmado`, `corregido` o `no_verificable` tras la revisión. */
  verificacion: string;
  /** Condiciones que acompañan al importe. */
  notaVerificacion: string;
  /** `lista`, `desde`, `fuentes en conflicto`, `componente Wompi`… */
  tipoPrecio: string;
  /** URL que respalda cada campo concreto del plan: `{ limites: "https://…" }`. */
  fuentesPorCampo: Record<string, string>;
};

/**
 * Estado publicable de una fila de costo tras la verificación independiente.
 * El estudio ya no publica un «costo total mensual» por competidor: publica
 * ejemplos bajo supuestos declarados, o nada.
 */
export type EstadoCosto = "ejemplo_confirmado" | "ejemplo_condicional" | "no_calculable";

/** Capa de servicio del ejemplo. Nunca se suman entre sí. */
export type Capa = "software" | "pagos";

export type Costo = {
  estado: EstadoCosto;
  esEjemplo: boolean;
  capa: Capa;
  /** Pesos/mes del ejemplo. `null` en las filas que no son ejemplo. */
  monto: number | null;
  /** Aritmética que reproduce el ejemplo, tal como la escribió la fuente. */
  formula: string;
  /** La misma cuenta con la convención de números de MESAPAY, para leerla. */
  formulaLegible: string;
  /** Segunda hipótesis del mismo ejemplo, con sus propias condiciones. */
  alternativa: {
    monto: number | null;
    condiciones: string;
    formula: string;
    formulaLegible: string;
  } | null;
  software: number | null;
  documentos: number | null;
  /** Cobro variable: % sobre ventas del software, o comisión del procesador. */
  variable: number | null;
  hardware: number | null;
  ivaEstado: string;
  plan: string;
  /** Supuestos del ejemplo. Van SIEMPRE a la vista junto al monto. */
  condiciones: string;
  /** Por qué no se puede calcular con información pública. */
  motivo: string;
  url: string | null;
  urlAdicional: string | null;
  /** URL que respalda un componente concreto del ejemplo. */
  fuentesPorCampo: Record<string, string>;
  fecha: string | null;
};

export type Competidor = {
  id: string;
  nombre: string;
  razonSocial: string;
  grupo: Grupo;
  clasificacion: Clasificacion;
  /** Si la ficha va en la comparación colombiana de la página. */
  enWeb: boolean;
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
  /** `tarifa comercial`, `cargo de software sobre venta neta`… */
  tipo: string;
  pais: string;
  /** El canal se ofrece en Colombia: decide si entra en la comparación. */
  enWeb: boolean;
  /** Es un cargo del software, no una comisión del procesador. */
  esCargoSoftware: boolean;
  canal: string;
  medio: string;
  /** Texto, no número: varias filas traen rango o promedio ponderado. */
  tasa: string;
  fijo: string;
  monedaFija: string;
  /** Equipos que publica el proveedor, textual. */
  hardware: string;
  /** Lo que el proveedor declara sobre impuestos. El estudio no añade ninguno. */
  iva: string;
  plazoAbono: string;
  retenciones: string;
  citaTextual: string;
  url: string | null;
  fecha: string | null;
  nivelFuente: "primaria" | "secundaria";
  notas: string;
  verificacion: string;
};

/**
 * Observación del reporte regulatorio de Credibanco: lo que una entidad
 * reportó para un trimestre, una red, un producto y un segmento. No es una
 * tarifa ofrecida a un restaurante y no se promedia con las demás.
 */
export type ReporteComision = {
  tipo: string;
  entidad: string;
  bancoReportante: string;
  red: string;
  producto: string;
  segmento: string;
  periodo: string;
  metrica: string;
  hoja: string;
  celdasCredito: string;
  celdasDebito: string;
  credito: { min: string; max: string; promedio: string };
  debito: { min: string; max: string; promedio: string };
  notas: string;
  url: string | null;
  fecha: string | null;
};

export type ProveedorComision = {
  competidorId: string;
  proveedor: string;
  grupo: Grupo | null;
  filas: FilaComision[];
  costos: Record<PerfilId, Costo>;
};

export type RangoCosto = {
  ejemplos: number;
  noCalculables: number;
};

/** Hallazgo publicable: texto ya redactado y aprobado, con su fuente. */
export type Afirmacion = {
  id: string;
  texto: string;
  /** Alcance bajo el que la afirmación es cierta. Va pegada al texto. */
  condicion: string;
  fuente: string;
  url: string | null;
  urlAdicional: string | null;
  fecha: string | null;
  orden: number;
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
  competidores: number;
  celdas: number;
  /** Celdas con un sí, un parcial o un no sostenido por una fuente. */
  acreditadas: number;
  /** Celdas sin documentación pública que lo confirme o lo descarte. */
  noVerificadas: number;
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
  costosPorPerfil: Record<PerfilId, RangoCosto>;
  /**
   * Matriz destacada: las funcionalidades marcadas como prioritarias y los
   * competidores que llegan al umbral de celdas documentadas. Sale de los
   * datos (`taxonomia.csv` y `meta.csv`), no de una lista de nombres.
   */
  destacada: {
    umbral: number;
    funcionalidades: string[];
    competidores: string[];
    celdas: number;
    acreditadas: number;
  };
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
  /** Número de referencia estable; el PDF cita «[12]» y el anexo lo resuelve. */
  ref: number;
};

export type Estudio = {
  version: 1;
  /**
   * `false` mientras la investigación esté en verificación: la página sale
   * con `noindex` y su aviso, y el PDF con la marca de BORRADOR.
   */
  verificado: boolean;
  /**
   * `true` mientras los CSV sean los de la investigación y no el conjunto
   * publicable verificado. La página lo dice en lugar de presentar como
   * verificado algo que nadie verificó.
   */
  provisional: boolean;
  fechaCorte: string;
  tasas: Tasa[];
  perfiles: Perfil[];
  bloques: Bloque[];
  competidores: Competidor[];
  mesapay: {
    funcionalidades: Record<string, { valor: Valor; nota: string }>;
    /**
     * Precio por plan. Lo fija el dueño cuando vea los costos de la
     * competencia; mientras sea `null` no se publica tarifa ni ejemplo de
     * costo propio, y el estudio no se puede marcar como verificado.
     */
    precios: null | { plan: string; precio: number; moneda: string; unidad: string }[];
    /**
     * Comisión del datáfono declarada por MESAPAY. No es una tarifa con
     * fuente pública: se publica rotulada como declaración, con su fecha,
     * y los conceptos que no se han comunicado quedan nombrados como
     * pendientes, nunca rellenados.
     */
    comisionPagos: null | {
      canal: string;
      franquicias: string;
      /** Porcentaje tal cual: 1.6 significa 1.6 %. */
      tasa: number;
      fecha: string | null;
      fuente: string;
      pendientes: string[];
    };
  };
  comisiones: {
    proveedores: ProveedorComision[];
    excluidas: { proveedor: string; motivo: string }[];
    reportes: ReporteComision[];
  };
  /** Hallazgos publicables; vacío mientras no haya texto aprobado. */
  afirmaciones: Afirmacion[];
  /** Ids de los temas abiertos; el texto vive en `comparativa.pendientes.<id>`. */
  pendientes: string[];
  descartados: { nombre: string; motivo: string }[];
  resumen: Resumen;
  fuentes: Fuente[];
};
