#!/usr/bin/env node
/**
 * Compila el «Estudio de costos y funcionalidades de la competencia».
 *
 *   node scripts/build-competencia.mjs           escribe estudio.json
 *   node scripts/build-competencia.mjs --check    valida y avisa si el JSON
 *                                                 quedó desactualizado
 *
 * ÚNICA FUENTE DE DATOS. Los CSV de `src/content/competencia/fuentes/` son
 * lo que entregó la investigación; este script los valida y los convierte en
 * `src/content/competencia/estudio.json`, que es lo único que leen la página
 * pública (/comparativa) y el PDF. Cuando lleguen correcciones se reemplaza
 * el CSV, se corre este script y nada más cambia: ninguna cifra de
 * competidor vive en el JSX ni en los catálogos de traducción.
 *
 * El script FALLA (código 1) si:
 *   - a un competidor le falta una de las 51 celdas de la taxonomía;
 *   - una celda de funcionalidad no vale `si|parcial|no|no_verificado`
 *     (A1..G9) o está vacía (G10..G13, que son texto libre);
 *   - una cifra publicada (precio, comisión, costo) no trae URL y fecha de
 *     consulta, o la fecha no es ISO o es futura;
 *   - un ejemplo de costo no trae condiciones visibles o no cuadra con su
 *     desglose;
 *   - una fila «no calculable» no explica el motivo;
 *   - un nombre de competidor de un CSV no existe en competidores.csv;
 *   - la nota pública de MESAPAY filtra una ruta de código interna.
 *
 * COSTOS. Tras la verificación independiente, el estudio NO publica un
 * «costo total mensual» por competidor. Publica (a) los precios tal como los
 * publica cada proveedor y (b) ejemplos de costo recurrente bajo supuestos
 * declarados, sólo para las filas marcadas `ejemplo_confirmado` o
 * `ejemplo_condicional`, cada una con su texto de `condiciones` a la vista
 * junto al monto. Todo lo demás es «no calculable con información pública»
 * con su motivo. No se suma software con comisiones de pago.
 *
 * COMISIONES. Se publican tal como las publica el proveedor. El script NO
 * añade IVA a ninguna tarifa: la columna `iva_sobre_comision` se publica
 * como «IVA según el proveedor».
 *
 * HALLAZGOS. Salen de `afirmaciones.csv` (texto ya redactado y aprobado, con
 * fuente). El script no deriva ni redacta titulares sobre competidores.
 *
 * COLUMNAS NUEVAS (las trae el conjunto `publicable/`; si faltan, el script
 * las deriva de forma conservadora y marca el estudio como provisional):
 *   costo_total.csv       estado, condiciones
 *   funcionalidades.csv   alcance (el matiz de un «parcial»)
 *   afirmaciones.csv      id, titulo, texto, fuente_url, fecha_consulta, orden
 *
 * El guardarraíl de vitest (src/content/competencia/competencia.test.ts)
 * corre este mismo script con --check, así que un CSV roto o un JSON viejo
 * rompen el build antes de publicarse.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const CONTENT = join(ROOT, "src/content/competencia");
// `--fuentes` y `--salida` existen para las pruebas del validador: corren el
// compilador contra copias mutadas de los CSV sin tocar las del repositorio.
const argv = process.argv.slice(2);
const opcion = (nombre) => {
  const i = argv.indexOf(nombre);
  return i >= 0 ? argv[i + 1] : null;
};
const FUENTES = opcion("--fuentes") ?? join(CONTENT, "fuentes");
const OUT = opcion("--salida") ?? join(CONTENT, "estudio.json");

const VALORES = ["si", "parcial", "no", "no_verificado"];
/** Estados de una fila de costo tras la verificación. */
const ESTADOS_COSTO = ["ejemplo_confirmado", "ejemplo_condicional", "no_calculable"];
/** Veredictos del verificador → estado publicable, cuando el CSV los trae. */
const VERIFICACION = ["confirmado", "corregido", "no_verificable"];
const VEREDICTO_A_ESTADO = {
  confirmado: "ejemplo_confirmado",
  discrepancia: "no_calculable",
  no_verificable: "no_calculable",
};
/**
 * Grupos del estudio. El número lo trae la columna `grupo` de
 * competidores.csv («1. POS / gestión…»); el nombre publicado también sale de
 * ahí. Nada depende de la cantidad ni de la identidad de los competidores: si
 * la investigación añade un grupo nuevo, el script falla pidiendo decidir
 * en qué tabla va (software o capa de cobro) en vez de inventarlo.
 */
const GRUPOS = { 1: "pos", 2: "qr", 3: "pagos" };
/**
 * Proveedores de comisiones que NO se publican, con el motivo. Se comparan
 * por prefijo del nombre (sin tildes ni mayúsculas) para que un cambio de
 * redacción en el CSV no los vuelva a colar.
 */
const COMISIONES_NO_PUBLICADAS = [
  {
    prefijo: "kushki",
    motivo:
      "Kushki es el procesador de pagos de MESAPAY, no un competidor del estudio. Su tarifa no se publica acá porque MESAPAY tampoco publica su comisión de pagos.",
  },
];

const errors = [];
const fail = (msg) => errors.push(msg);

/* ------------------------------- CSV ------------------------------- */

/** Parser RFC 4180 (comillas, comas y saltos de línea dentro de campo). */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  let i = 0;
  const src = text.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  while (i < src.length) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        continue;
      }
      field += c;
      i++;
      continue;
    }
    if (c === '"') {
      quoted = true;
      i++;
      continue;
    }
    if (c === ",") {
      row.push(field);
      field = "";
      i++;
      continue;
    }
    if (c === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i++;
      continue;
    }
    field += c;
    i++;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((v) => v.trim() !== ""));
}

/** Columnas que trajo cada CSV leído: sirve para saber si el conjunto ya es el publicable. */
const columnas = new Map();

function existeCsv(name) {
  return existsSync(join(FUENTES, name));
}

function readCsv(name, { opcional = false } = {}) {
  if (opcional && !existeCsv(name)) {
    columnas.set(name, []);
    return [];
  }
  const rows = parseCsv(readFileSync(join(FUENTES, name), "utf8"));
  const [header, ...body] = rows;
  const cols = header.map((h) => h.trim());
  columnas.set(name, cols);
  return body.map((r, idx) => {
    const obj = { __row: idx + 2, __file: name };
    cols.forEach((c, j) => {
      obj[c] = (r[j] ?? "").trim();
    });
    return obj;
  });
}

/* ---------------------------- utilidades ---------------------------- */

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Fecha de consulta: ISO, existente de verdad (nada de 31 de febrero) y no
 * posterior a la fecha de corte del estudio. Una fuente no se puede haber
 * consultado después del cierre.
 */
let fechaCorteGlobal = null;
function checkFecha(value, where) {
  const raw = clean(value);
  if (!ISO_DATE.test(raw)) {
    fail(`${where}: fecha de consulta "${value}" no es AAAA-MM-DD`);
    return null;
  }
  const [y, m, d] = raw.split("-").map(Number);
  const fecha = new Date(Date.UTC(y, m - 1, d));
  if (
    fecha.getUTCFullYear() !== y ||
    fecha.getUTCMonth() !== m - 1 ||
    fecha.getUTCDate() !== d
  ) {
    fail(`${where}: la fecha "${raw}" no existe en el calendario`);
    return null;
  }
  if (fechaCorteGlobal && raw > fechaCorteGlobal) {
    fail(`${where}: la fecha "${raw}" es posterior al corte del estudio (${fechaCorteGlobal})`);
    return null;
  }
  return raw;
}

function checkUrl(value, where) {
  if (!/^https?:\/\//.test(value)) {
    fail(`${where}: falta la URL de la fuente (valor: "${value}")`);
    return null;
  }
  return value;
}

/**
 * Número canónico del CSV: punto decimal y SIN separador de miles, como
 * fija `ESQUEMA.md`. Nada de limpiar puntos «por si acaso»: eso convertía
 * USD 8.95 en 895 y 3 UF en 30.
 *
 * `entero` se usa para los importes en pesos, que no llevan decimales.
 * Una celda vacía, o un texto como «no publicado», devuelve null: no hay
 * dato aprobado, y eso no es un cero.
 */
function decimal(value, where, { required = false, entero = false } = {}) {
  const raw = clean(value).replace(/^\$/, "").trim();
  if (raw === "" || /^no\b/i.test(raw)) {
    if (required) fail(`${where}: se esperaba una cifra y vino "${raw}"`);
    return null;
  }
  if (!/^-?\d+(\.\d+)?$/.test(raw)) {
    fail(
      `${where}: "${raw}" no es un número canónico. El CSV usa punto decimal ` +
        `y no lleva separador de miles (ESQUEMA.md)`,
    );
    return null;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    fail(`${where}: "${raw}" no es un número`);
    return null;
  }
  if (n < 0) {
    fail(`${where}: "${raw}" es negativo; un importe publicado no puede serlo`);
    return null;
  }
  if (entero && !Number.isInteger(n)) {
    fail(`${where}: "${raw}" tiene decimales y los importes en pesos son enteros`);
    return null;
  }
  return n;
}

/**
 * Evalúa la aritmética publicada de un ejemplo («144900 + 12900 + 9000»,
 * «(24000000 × 0,0265 + 540 × 700) × 1,19», «redondear(a + b/12)») y la
 * compara con el monto. Es el guardarraíl que de verdad protege un ejemplo:
 * si la cuenta no da el importe, la cuenta o el importe están mal.
 *
 * Parser propio, no `eval`: sólo números, + − × * / y paréntesis.
 * Devuelve `null` cuando el texto no es una fórmula aritmética.
 */
/** Deja la fórmula en aritmética pura: sin «redondear», sin espacios y con punto decimal. */
function normalizarFormula(texto) {
  const src = clean(texto)
    .replace(/redondear/gi, "")
    .replace(/[×·]/g, "*")
    .replace(/[−–—]/g, "-")
    .replace(/(\d),(\d)/g, "$1.$2")
    .replace(/\s+/g, "");
  return src && /^[\d.+\-*/()]+$/.test(src) ? src : "";
}

function evaluarFormula(texto) {
  const src = normalizarFormula(texto);
  if (!src) return null;
  let i = 0;
  const peek = () => src[i];
  const expr = () => {
    let v = term();
    if (v === null) return null;
    while (peek() === "+" || peek() === "-") {
      const op = src[i++];
      const r = term();
      if (r === null) return null;
      v = op === "+" ? v + r : v - r;
    }
    return v;
  };
  const term = () => {
    let v = factor();
    if (v === null) return null;
    while (peek() === "*" || peek() === "/") {
      const op = src[i++];
      const r = factor();
      if (r === null) return null;
      v = op === "*" ? v * r : v / r;
    }
    return v;
  };
  const factor = () => {
    if (peek() === "(") {
      i++;
      const v = expr();
      if (src[i] !== ")") return null;
      i++;
      return v;
    }
    const m = /^-?\d+(\.\d+)?/.exec(src.slice(i));
    if (!m) return null;
    i += m[0].length;
    return Number(m[0]);
  };
  const valor = expr();
  return valor === null || i !== src.length || !Number.isFinite(valor) ? null : valor;
}

/* -------- presentación de una fórmula, con la convención de la casa -------- */

const MILES = new Intl.NumberFormat("en-US", { maximumFractionDigits: 6 });

/**
 * Convierte la fórmula de un ejemplo en algo legible, con la convención de
 * números de MESAPAY (miles con coma, decimales con punto):
 *
 *   3 x 159000 + 3 x 99900   ->  3 × $159,000 + 3 × $99,900
 *   (24000000 x 0,0329 + 540 x 800) x 1,19
 *                            ->  (24,000,000 × 3.29 % + 540 × $800) × 1.19
 *
 * El validador sigue evaluando la fórmula ORIGINAL: esto es sólo la cara
 * que se lee. Las reglas de presentación salen de la propia cuenta:
 *   · un factor menor que 1 es una tasa y se escribe en por ciento;
 *   · lo que se multiplica por una tasa es una base y va sin signo de peso;
 *   · en un producto de dos enteros, el menor es la cantidad y el mayor el
 *     precio unitario, que sí lleva signo de peso;
 *   · un sumando suelto de cuatro cifras o más es un importe.
 */
function formulaLegible(texto) {
  const src = normalizarFormula(texto);
  if (!src) return "";

  let i = 0;
  const num = () => {
    const m = /^-?\d+(\.\d+)?/.exec(src.slice(i));
    if (!m) return null;
    i += m[0].length;
    return { tipo: "num", valor: Number(m[0]) };
  };
  const factor = () => {
    if (src[i] === "(") {
      i++;
      const e = expr();
      if (src[i] !== ")") return null;
      i++;
      return { tipo: "grupo", hijo: e };
    }
    return num();
  };
  const term = () => {
    let a = factor();
    if (!a) return null;
    while (src[i] === "*" || src[i] === "/") {
      const op = src[i++];
      const b = factor();
      if (!b) return null;
      a = { tipo: op === "*" ? "mul" : "div", a, b };
    }
    return a;
  };
  const expr = () => {
    let a = term();
    if (!a) return null;
    while (src[i] === "+" || src[i] === "-") {
      const op = src[i++];
      const b = term();
      if (!b) return null;
      a = { tipo: op === "+" ? "add" : "sub", a, b };
    }
    return a;
  };
  let raiz = expr();
  if (!raiz || i !== src.length) return "";
  // «redondear(a + b)» deja un grupo que envuelve toda la cuenta: sobra.
  while (raiz.tipo === "grupo") raiz = raiz.hijo;

  const esTasa = (n) => n.tipo === "num" && n.valor > 0 && n.valor < 1;
  const esImporte = (n) => n.tipo === "num" && Number.isInteger(n.valor) && n.valor >= 1000;
  const pinta = (n, comoDinero) => {
    if (n.tipo === "num") {
      if (esTasa(n)) return MILES.format(Number((n.valor * 100).toPrecision(10))) + " %";
      const texto = MILES.format(n.valor);
      return comoDinero ? "$" + texto : texto;
    }
    if (n.tipo === "grupo") return "(" + pinta(n.hijo, false) + ")";
    // Un importe repartido: «$120,990 / 12».
    if (n.tipo === "div") return pinta(n.a, esImporte(n.a)) + " / " + pinta(n.b, false);
    if (n.tipo === "mul") {
      if (esTasa(n.a) || esTasa(n.b)) return pinta(n.a, false) + " × " + pinta(n.b, false);
      // «cantidad × precio unitario», en ese orden: 540 × $800, 3 × $159,000,
      // 900 × $75. El tamaño no distingue cuál es cuál —hay 4,620 cobros de
      // $700—, pero el orden de lectura sí.
      if (n.a.tipo === "num" && n.b.tipo === "num") {
        return pinta(n.a, false) + " × " + pinta(n.b, true);
      }
      return pinta(n.a, false) + " × " + pinta(n.b, false);
    }
    const signo = n.tipo === "add" ? "+" : "−";
    return pinta(n.a, esImporte(n.a)) + " " + signo + " " + pinta(n.b, esImporte(n.b));
  };
  return pinta(raiz, esImporte(raiz));
}

/** Importe en pesos: entero, sin decimales. */
function money(value, where, opts = {}) {
  return decimal(value, where, { ...opts, entero: true });
}

function num(value, where) {
  const n = Number((value ?? "").trim());
  if (!Number.isFinite(n)) {
    fail(`${where}: "${value}" no es un número`);
    return 0;
  }
  return n;
}

const clean = (s) => (s ?? "").trim();
/**
 * ¿Esta oferta o este canal se vende en Colombia? La elegibilidad de la
 * comparación colombiana se decide POR FILA, con su propio país, no por la
 * presencia del proveedor en el país: que Poster opere aquí no acredita que
 * su tarjeta en pesos mexicanos se venda aquí.
 */
const esDeColombia = (pais) => /colombia/i.test(clean(pais));
/** Minúsculas sin tildes — para comparar nombres sin depender de la redacción. */
const fold = (s) =>
  clean(s)
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "");
/**
 * Diccionario JSON `{campo: url}` de la columna `fuentes_por_campo`. Un
 * JSON ilegible es un error del conjunto, no algo que se ignore en silencio.
 */
function fuentesPorCampo(valor, where) {
  const raw = clean(valor);
  if (!raw || raw === "{}") return {};
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch {
    fail(`${where}: fuentes_por_campo no es un JSON válido`);
    return {};
  }
  const out = {};
  for (const [campo, url] of Object.entries(obj)) {
    if (typeof url !== "string" || !/^https?:\/\//.test(url)) {
      fail(`${where}: fuentes_por_campo.${campo} no es una URL`);
      continue;
    }
    out[campo] = url;
  }
  return out;
}

/**
 * Lista de URLs de una celda. El conjunto usa dos formas: separadas por
 * " | " (`fuentes_ficha`) y como arreglo JSON (`fuentes_consultadas`).
 */
const urlList = (s) => {
  const raw = clean(s);
  if (!raw) return [];
  if (raw.startsWith("[")) {
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        return arr.filter((u) => typeof u === "string" && /^https?:\/\//.test(u));
      }
    } catch {
      /* no es JSON: se intenta la otra forma */
    }
  }
  return raw
    .split("|")
    .map((u) => u.trim())
    .filter((u) => /^https?:\/\//.test(u));
};

/* ------------------------------ build ------------------------------ */

export function buildEstudio() {
  errors.length = 0;

  /* --- meta y tasas --- */
  const metaRows = readCsv("meta.csv");
  const meta = {};
  for (const r of metaRows) meta[r.clave] = r.valor;
  fechaCorteGlobal = null;
  const fechaCorte = checkFecha(clean(meta.fecha_corte), "meta.csv (fecha_corte)");
  fechaCorteGlobal = fechaCorte;
  const tasas = [];
  for (const r of metaRows) {
    const where = `meta.csv:${r.__row} (${r.clave})`;
    meta[r.clave] = r.valor;
    if (r.clave.startsWith("trm_") || r.clave.startsWith("tasa_")) {
      tasas.push({
        clave: r.clave,
        valor: num(r.valor, where),
        url: checkUrl(r.fuente_url, where),
        fecha: checkFecha(r.fecha_consulta, where),
      });
    }
  }
  if (!["si", "no"].includes(clean(meta.verificado))) {
    fail(`meta.csv (verificado): se esperaba "si" o "no" y vino "${meta.verificado}"`);
  }
  const verificado = clean(meta.verificado) === "si";
  // Cuántas celdas acreditadas entre las funcionalidades prioritarias tiene
  // que tener un competidor para entrar en la matriz destacada. Vive en
  // meta.csv, no en el código: cuando crezca la cobertura se sube ahí.
  const umbralDestacada = Number(clean(meta.umbral_matriz_destacada) || 0);
  if (!Number.isFinite(umbralDestacada) || umbralDestacada < 0) {
    fail(`meta.csv (umbral_matriz_destacada): "${meta.umbral_matriz_destacada}" no es un entero`);
  }

  /* --- taxonomía --- */
  const taxRows = readCsv("taxonomia.csv");
  const bloquesMap = new Map();
  const taxById = new Map();
  for (const r of taxRows) {
    const where = `taxonomia.csv:${r.__row}`;
    // El id de una funcionalidad y el de su bloque viajan a la plantilla
    // del PDF y a los anclajes de la página. Se limitan al formato de la
    // taxonomía (A1…G13, bloque A…Z) para que no pueda entrar por ahí
    // nada que haya que interpretar como marcado.
    if (!/^[A-Z][0-9]{1,2}$/.test(r.id ?? "")) {
      fail(`${where}: el id "${r.id}" no tiene el formato de la taxonomía (letra + número)`);
    }
    if (!/^[A-Z]$/.test(r.bloque ?? "")) {
      fail(`${where}: el bloque "${r.bloque}" no es una sola letra mayúscula`);
    }
    if (!["enum", "texto"].includes(r.tipo)) fail(`${where}: tipo "${r.tipo}" no es enum|texto`);
    if (taxById.has(r.id)) fail(`${where}: la funcionalidad ${r.id} está repetida`);
    if (clean(r.prioritaria) && !["si", "no"].includes(clean(r.prioritaria))) {
      fail(`${where}: prioritaria "${r.prioritaria}" no es si|no`);
    }
    // «Prioritaria» marca las funcionalidades de la matriz destacada. La
    // lista vive aquí y en ningún otro sitio: ni el JSX ni el PDF la repiten.
    const prioritaria = clean(r.prioritaria) === "si";
    const f = { id: r.id, nombre: r.nombre, tipo: r.tipo, bloque: r.bloque, prioritaria };
    taxById.set(r.id, f);
    if (!bloquesMap.has(r.bloque)) {
      bloquesMap.set(r.bloque, { id: r.bloque, nombre: r.bloque_nombre, funcionalidades: [] });
    }
    bloquesMap.get(r.bloque).funcionalidades.push({
      id: f.id,
      nombre: f.nombre,
      tipo: f.tipo,
      prioritaria,
    });
  }
  const bloques = [...bloquesMap.values()];
  const TOTAL_CELDAS = taxById.size;

  /* --- perfiles --- */
  const perfiles = readCsv("perfiles.csv").map((r) => {
    const where = `perfiles.csv:${r.__row}`;
    // El id del perfil viaja a los títulos y a los anclajes de ambas
    // salidas: P seguido de un dígito, nada más.
    if (!/^P[0-9]$/.test(r.perfil ?? "")) {
      fail(`${where}: el perfil "${r.perfil}" no tiene el formato P1, P2, P3`);
    }
    return {
      id: r.perfil,
      sedes: num(r.sedes, where),
      mesas: num(r.mesas, where),
      cajas: num(r.cajas, where),
      meseros: num(r.meseros, where),
      usuarios: num(r.usuarios, where),
      kds: num(r.kds, where),
      ventasMesCop: num(r.ventas_mes_cop, where),
      transaccionesMes: num(r.transacciones_mes, where),
      porcentajeDigital: num(r.porcentaje_digital, where),
    };
  });
  const perfilIds = perfiles.map((p) => p.id);

  /* --- competidores --- */
  const compRows = readCsv("competidores.csv");
  const competidores = [];
  const byNombre = new Map();
  const descartados = [];
  for (const r of compRows) {
    const where = `competidores.csv:${r.__row} (${r.nombre})`;
    if (r.estado_estudio === "descartado") {
      descartados.push({
        nombre: r.nombre,
        motivo: clean(r.motivo_inclusion_exclusion),
      });
      continue;
    }
    if (r.estado_estudio !== "incluido") {
      fail(`${where}: estado_estudio "${r.estado_estudio}" no es incluido|descartado`);
      continue;
    }
    const grupoNum = Number(clean(r.grupo).match(/^(\d)/)?.[1]);
    const grupo = GRUPOS[grupoNum];
    if (!grupo) {
      fail(
        `${where}: grupo "${r.grupo}" no corresponde a ninguno de los del estudio. ` +
          `Si la investigación añadió un grupo, decide en qué tabla va (software o ` +
          `capa de cobro) y agrégalo a GRUPOS en scripts/build-competencia.mjs`,
      );
    }
    if (!["directo", "parcial", "referencia", "descartado"].includes(r.clasificacion)) {
      fail(`${where}: clasificacion "${r.clasificacion}" no es directo|parcial|referencia|descartado`);
    }
    // Celda vacía = no hay dato aprobado. No se pinta como «no» ni como cero.
    for (const [campo, valor] of [
      ["opera_colombia", r.opera_colombia],
      ["opera_mexico", r.opera_mexico],
    ]) {
      if (valor && !["si", "no", "parcial", "no_verificado"].includes(valor)) {
        fail(`${where}: ${campo} "${valor}" no es si|no|parcial|no_verificado`);
      }
    }
    if (clean(r.en_web) && !["si", "no"].includes(clean(r.en_web))) {
      fail(`${where}: en_web "${r.en_web}" no es si|no`);
    }
    const c = {
      id: r.competidor_id,
      nombre: r.nombre,
      razonSocial: clean(r.razon_social),
      grupo,
      clasificacion: r.clasificacion,
      operaColombia: clean(r.opera_colombia) || "no_verificado",
      operaMexico: clean(r.opera_mexico) || "no_verificado",
      // `en_web` decide qué fichas salen en la comparación colombiana. Si la
      // columna no viene, se cae a la clasificación anterior.
      enWeb: clean(r.en_web) ? clean(r.en_web) === "si" : r.clasificacion !== "referencia",
      paisOrigen: clean(r.pais_origen),
      paisesOperacion: clean(r.paises_operacion),
      segmento: clean(r.segmento_objetivo),
      mensajePrincipal: clean(r.mensaje_principal),
      urlOficial: clean(r.url_oficial) ? checkUrl(r.url_oficial, where) : null,
      fuentesFicha: urlList(r.fuentes_ficha),
      fechaConsulta: clean(r.fecha_consulta) ? checkFecha(r.fecha_consulta, where) : null,
      planes: [],
      costos: {},
      funcionalidades: {},
    };
    if (byNombre.has(c.nombre)) fail(`${where}: el nombre "${c.nombre}" está repetido`);
    byNombre.set(c.nombre, c);
    competidores.push(c);
  }

  /** Resuelve el nombre de un CSV satélite a su competidor. */
  const resolve = (nombre, where) => {
    const c = byNombre.get(clean(nombre));
    if (!c) fail(`${where}: "${nombre}" no existe entre los competidores incluidos`);
    return c ?? null;
  };

  /* --- precios publicados --- */
  for (const r of readCsv("precios.csv")) {
    const where = `precios.csv:${r.__row} (${r.competidor} / ${r.plan})`;
    const c = resolve(r.competidor, where);
    if (!c) continue;
    // Una tarifa que el proveedor no publica NO se convierte en cero: se
    // publica como «no publica la tarifa», con su motivo si lo hay.
    const bruto = clean(r.precio);
    const hayCifra = bruto !== "" && /\d/.test(bruto) && !/^no\b/i.test(bruto);
    const precio = hayCifra ? decimal(bruto, where, { required: true }) : null;
    const fecha = clean(r.fecha_consulta) ? checkFecha(r.fecha_consulta, where) : null;
    const url = clean(r.url) ? checkUrl(r.url, where) : null;
    if (precio !== null && (!url || !fecha)) {
      fail(`${where}: precio publicado sin URL o sin fecha de consulta`);
    }
    // Moneda y periodo acompañan SIEMPRE a la cantidad.
    if (precio !== null && !clean(r.moneda)) fail(`${where}: un precio necesita su moneda`);
    if (precio !== null && precio > 0 && !clean(r.periodo)) {
      fail(`${where}: un precio necesita su periodicidad`);
    }
    if (clean(r.nivel_fuente) && !["primaria", "secundaria"].includes(r.nivel_fuente)) {
      fail(`${where}: nivel_fuente "${r.nivel_fuente}" no es primaria|secundaria`);
    }
    if (clean(r.verificacion) && !VERIFICACION.includes(clean(r.verificacion))) {
      fail(`${where}: verificacion "${r.verificacion}" no es ${VERIFICACION.join("|")}`);
    }
    if (clean(r.verificacion) === "no_verificable" && precio !== null) {
      fail(`${where}: un precio «no_verificable» no puede publicar una cifra`);
    }
    c.planes.push({
      plan: clean(r.plan),
      pais: clean(r.pais),
      /** Se publica en la comparación colombiana sólo si la oferta es de aquí. */
      enWeb: esDeColombia(r.pais),
      precio,
      /** Texto tal como viene cuando no hay cifra («no verificado», «no publicado»). */
      precioTexto: hayCifra ? "" : bruto,
      moneda: clean(r.moneda),
      precioCopEquiv: money(r.precio_cop_equiv, where),
      tasaUsada: clean(r.trm_o_tasa_usada),
      periodo: clean(r.periodo),
      descuentoAnual: clean(r.descuento_anual),
      unidad: clean(r.unidad),
      incluye: clean(r.incluye),
      limites: clean(r.limites),
      costosAparte: clean(r.costos_aparte),
      permanenciaPrueba: clean(r.permanencia_prueba),
      ivaIncluido: clean(r.iva_incluido),
      citaTextual: clean(r.cita_textual),
      url,
      urlAdicional: clean(r.url_adicional) ? checkUrl(r.url_adicional, where) : null,
      fecha,
      nivelFuente: clean(r.nivel_fuente) || "primaria",
      notas: clean(r.notas),
      verificacion: clean(r.verificacion),
      /** Condiciones que se muestran junto al importe. */
      notaVerificacion: clean(r.nota_verificacion),
      /** `lista`, `desde`, `fuentes en conflicto`, `componente Wompi`… */
      tipoPrecio: clean(r.tipo_precio),
      /**
       * URL que respalda cada condición del plan. Permite citar la fuente
       * del campo concreto («límites») y no sólo la de la tarjeta entera.
       */
      fuentesPorCampo: fuentesPorCampo(r.fuentes_por_campo, where),
    });
  }

  /* --- costo recurrente por perfil: ejemplos y no calculables --- */
  for (const r of readCsv("costo_total.csv")) {
    const where = `costo_total.csv:${r.__row} (${r.competidor} / ${r.perfil})`;
    const c = resolve(r.competidor, where);
    if (!c) continue;
    if (!perfilIds.includes(r.perfil)) {
      fail(`${where}: perfil "${r.perfil}" no está en perfiles.csv`);
      continue;
    }

    // Estado publicable. Con el conjunto verificado viene en la columna
    // `estado` (o `veredicto`); con los CSV de investigación se deriva de
    // forma conservadora: nada se publica como ejemplo confirmado si nadie
    // lo confirmó, y un «calculable» de la investigación es, como mucho,
    // un ejemplo condicional.
    let estado = clean(r.estado) || clean(r.calculable);
    if (!ESTADOS_COSTO.includes(estado) && clean(r.veredicto)) {
      estado = VEREDICTO_A_ESTADO[clean(r.veredicto)] ?? "";
    }
    // Conjuntos anteriores a la verificación traían `calculable` en si|no.
    if (estado === "si") estado = "ejemplo_condicional";
    if (estado === "no" || !estado) estado = "no_calculable";
    if (!ESTADOS_COSTO.includes(estado)) {
      fail(`${where}: estado "${estado}" no es ${ESTADOS_COSTO.join("|")}`);
      continue;
    }
    const esEjemplo = estado !== "no_calculable";

    const software = money(r.software_cop, where);
    const documentos = money(r.documentos_dian_cop, where);
    const variable = money(r.comisiones_pago_cop, where);
    const hardware = money(r.hardware_amort_24m_cop, where);
    const monto = esEjemplo ? money(r.costo_total_mensual_cop, where, { required: true }) : null;
    // Se lee para validar que sea numérica, pero NO se publica.
    money(r.cota_minima_o_referencia_cop, where);
    const fecha = checkFecha(r.fecha_consulta, where);
    const url = checkUrl(r.url_fuente, where);

    // Las condiciones van SIEMPRE junto al monto, nunca en un tooltip: un
    // ejemplo sin sus condiciones se lee como un precio y no lo es.
    // Sin relleno: si `condiciones` está vacío, falta el dato. Rellenarlo
    // con el desglose dejaba pasar un ejemplo sin condiciones declaradas,
    // que es justo lo que no puede publicarse junto a un monto.
    const condiciones = clean(r.condiciones);
    if (esEjemplo && !condiciones) {
      fail(`${where}: un ejemplo de costo necesita su texto de condiciones`);
    }
    if (!esEjemplo && !clean(r.motivo_no_calculable) && !clean(r.nota)) {
      fail(`${where}: fila «no calculable» sin motivo`);
    }
    // La aritmética del ejemplo vive en `formula` y tiene que dar el monto.
    // Los componentes son un desglose parcial —Loggro declara sólo la base
    // del plan—, así que se comprueba que no superen el total, no que lo
    // sumen exactamente.
    const comprobarFormula = (textoFormula, importe, etiqueta) => {
      if (importe === null) return;
      if (!clean(textoFormula)) {
        fail(`${where}${etiqueta}: un ejemplo necesita la fórmula que lo reproduce`);
        return;
      }
      const calculado = evaluarFormula(textoFormula);
      if (calculado === null) {
        fail(`${where}${etiqueta}: la fórmula "${textoFormula}" no es una cuenta evaluable`);
        return;
      }
      if (Math.abs(Math.round(calculado) - importe) > 1) {
        fail(
          `${where}${etiqueta}: la fórmula "${textoFormula}" da ${Math.round(calculado)} ` +
            `y el ejemplo publica ${importe}`,
        );
      }
    };
    if (esEjemplo) {
      comprobarFormula(r.formula || r.desglose, monto, "");
      const componentes = [software, documentos, variable, hardware].filter((x) => x !== null);
      const suma = componentes.reduce((a, b) => a + b, 0);
      if (monto !== null && suma > monto) {
        fail(`${where}: los componentes (${suma}) superan el monto del ejemplo (${monto})`);
      }
    }
    if (monto !== null && (!url || !fecha)) {
      fail(`${where}: cifra de costo sin URL o sin fecha de consulta`);
    }
    if (c.costos[r.perfil]) fail(`${where}: el perfil ${r.perfil} está repetido`);
    // Una fila que no es ejemplo NO publica cifras. Ni total, ni «desde $X»,
    // ni componentes: la verificación retiró esos montos y una cota se lee
    // como un precio. Queda el plan considerado, el motivo y la fuente.
    const capa = clean(r.capa) || (c.grupo === "pagos" ? "pagos" : "software");
    if (!["software", "pagos"].includes(capa)) {
      fail(`${where}: capa "${capa}" no es software|pagos`);
    }
    const alternativa =
      esEjemplo && clean(r.monto_alternativo_cop)
        ? {
            monto: money(r.monto_alternativo_cop, where, { required: true }),
            condiciones: clean(r.condiciones_alternativas),
            formula: clean(r.formula_alternativa),
            formulaLegible: formulaLegible(clean(r.formula_alternativa)),
          }
        : null;
    if (alternativa && !alternativa.condiciones) {
      fail(`${where}: la variante alternativa necesita sus propias condiciones`);
    }
    if (alternativa) comprobarFormula(alternativa.formula, alternativa.monto, " (variante)");
    c.costos[r.perfil] = esEjemplo
      ? {
          estado,
          esEjemplo: true,
          capa,
          monto,
          formula: clean(r.formula) || clean(r.desglose),
          formulaLegible: formulaLegible(clean(r.formula) || clean(r.desglose)),
          alternativa,
          software,
          documentos,
          variable,
          hardware,
          ivaEstado: clean(r.iva_estado),
          plan: clean(r.plan_seleccionado),
          condiciones,
          motivo: "",
          url,
          urlAdicional: clean(r.url_adicional) ? checkUrl(r.url_adicional, where) : null,
          fuentesPorCampo: fuentesPorCampo(r.fuentes_por_campo, where),
          fecha,
        }
      : {
          estado,
          esEjemplo: false,
          capa,
          monto: null,
          formula: "",
          formulaLegible: "",
          alternativa: null,
          software: null,
          documentos: null,
          variable: null,
          hardware: null,
          ivaEstado: clean(r.iva_estado),
          plan: clean(r.plan_seleccionado),
          condiciones: "",
          motivo: clean(r.motivo_no_calculable) || clean(r.nota) || clean(r.condiciones),
          url,
          urlAdicional: clean(r.url_adicional) ? checkUrl(r.url_adicional, where) : null,
          fuentesPorCampo: fuentesPorCampo(r.fuentes_por_campo, where),
          fecha,
        };
  }

  /* --- matriz de funcionalidades --- */
  for (const r of readCsv("funcionalidades.csv")) {
    const where = `funcionalidades.csv:${r.__row} (${r.competidor} / ${r.funcionalidad_id})`;
    const c = resolve(r.competidor, where);
    if (!c) continue;
    const tax = taxById.get(r.funcionalidad_id);
    if (!tax) {
      fail(`${where}: la funcionalidad "${r.funcionalidad_id}" no está en taxonomia.csv`);
      continue;
    }
    let valor = clean(r.valor) || "no_verificado";
    if (tax.tipo === "enum") {
      if (!VALORES.includes(valor)) {
        fail(`${where}: valor "${valor}" no es ${VALORES.join("|")}`);
      }
    } else if (!valor) {
      // Texto libre sin dato aprobado: se trata como «no verificado».
      r.valor = "no_verificado";
    }
    // Una celda sin dato aprobado («no verificado») no tiene fuente que
    // citar: exigírsela convertiría el hueco en un error. Las acreditadas sí.
    const acreditada = valor !== "no_verificado" && valor !== "";
    const fecha = clean(r.fecha_consulta) ? checkFecha(r.fecha_consulta, where) : null;
    const url = clean(r.url) ? checkUrl(r.url, where) : null;
    if (acreditada && tax.tipo === "enum" && (!url || !fecha)) {
      fail(`${where}: una celda acreditada necesita URL y fecha de consulta`);
    }
    if (clean(r.verificacion) && !VERIFICACION.includes(clean(r.verificacion))) {
      fail(`${where}: verificacion "${r.verificacion}" no es ${VERIFICACION.join("|")}`);
    }
    if (c.funcionalidades[r.funcionalidad_id]) {
      fail(`${where}: la celda ${r.funcionalidad_id} está repetida`);
    }
    const alcance = clean(r.alcance);
    // Un «parcial» sin alcance no dice en qué se queda corto; un «no» sin
    // cita literal Y alcance no deja ver a qué planes o canales alcanza la
    // exclusión. El significado lo juzga una persona; esto sólo garantiza
    // que la información esté.
    if (valor === "parcial" && !alcance) {
      fail(`${where}: un «parcial» necesita su alcance`);
    }
    if (valor === "no" && !clean(r.cita_textual)) {
      fail(`${where}: un «no» necesita la cita literal que lo excluye`);
    }
    if (valor === "no" && !alcance) {
      fail(`${where}: un «no» necesita el alcance de la exclusión`);
    }
    c.funcionalidades[r.funcionalidad_id] = {
      valor,
      // Matiz de un «parcial»: «vía tercero», «solo para llevar», «módulo de
      // pago»… Va a la vista junto al glifo, no escondido en la evidencia.
      alcance,
      evidencia: clean(r.evidencia),
      citaTextual: clean(r.cita_textual),
      url,
      urlAdicional: clean(r.url_adicional) ? checkUrl(r.url_adicional, where) : null,
      /**
       * Páginas que se miraron para decidir la celda. Registran una
       * consulta: por sí solas NO acreditan la función, así que no se
       * publican como fuente del valor. Van al índice de fuentes.
       */
      fuentesConsultadas: urlList(r.fuentes_consultadas),
      /**
       * URL que respalda un campo concreto de la celda. En Restaurant.pe G8
       * la clave dice además cómo se leyó: «cita_textual (leído en
       * navegador)», porque la página monta el texto con JavaScript.
       */
      fuentesPorCampo: fuentesPorCampo(r.fuentes_por_campo, where),
      fecha,
      /** Fecha de la revisión de la celda; la llevan también las no verificadas. */
      fechaRevision: clean(r.fecha_revision) ? checkFecha(r.fecha_revision, where) : null,
    };
  }

  /* --- celdas completas por competidor --- */
  for (const c of competidores) {
    for (const id of taxById.keys()) {
      if (!c.funcionalidades[id]) {
        fail(`funcionalidades.csv: a ${c.nombre} le falta la celda ${id}`);
      }
    }
    const extra = Object.keys(c.funcionalidades).length - TOTAL_CELDAS;
    if (extra > 0) fail(`funcionalidades.csv: ${c.nombre} tiene ${extra} celda(s) de más`);
    // Un competidor puede no tener escenarios de costo (no se publicó
    // ninguno para él): entonces no aparece en esa sección y ya. Lo que no
    // se admite es tener unos perfiles sí y otros no, que se leería como un
    // hueco en la tabla.
    const conCosto = perfilIds.filter((p) => c.costos[p]);
    if (conCosto.length && conCosto.length !== perfilIds.length) {
      fail(
        `costo_total.csv: ${c.nombre} tiene escenario para ${conCosto.join(", ")} ` +
          `pero no para los demás perfiles`,
      );
    }
  }

  /* --- MESAPAY --- */
  const mesapayFuncs = {};
  for (const r of readCsv("mesapay_funcionalidades.csv")) {
    const where = `mesapay_funcionalidades.csv:${r.__row} (${r.id})`;
    const tax = taxById.get(r.id);
    if (!tax) {
      fail(`${where}: la funcionalidad "${r.id}" no está en taxonomia.csv`);
      continue;
    }
    if (!VALORES.includes(r.valor)) fail(`${where}: valor "${r.valor}" no es ${VALORES.join("|")}`);
    if (!clean(r.nota)) fail(`${where}: falta la nota pública`);
    // Nada de rutas de código ni de internals en la nota pública.
    // Cualquier ruta de archivo del repositorio, no sólo src/: una nota
    // pública no cita «docs/colombia/manual.md» ni «prisma/schema.prisma».
    if (/(^|\s|\()[\w.-]+\/[\w./-]+\.\w{1,5}\b/.test(r.nota) || /\.tsx?\b/.test(r.nota)) {
      fail(`${where}: la nota pública filtra una ruta de archivo interna`);
    }
    if (mesapayFuncs[r.id]) fail(`${where}: la celda ${r.id} está repetida`);
    mesapayFuncs[r.id] = { valor: r.valor, nota: clean(r.nota) };
  }
  for (const id of taxById.keys()) {
    if (!mesapayFuncs[id]) fail(`mesapay_funcionalidades.csv: falta la celda ${id}`);
  }

  /* --- afirmaciones: los hallazgos publicables, ya redactados --- */
  const afirmaciones = [];
  for (const r of readCsv("afirmaciones.csv", { opcional: true })) {
    const where = `afirmaciones.csv:${r.__row} (${r.id})`;
    if (!clean(r.id)) {
      fail(`${where}: falta el id`);
      continue;
    }
    // El texto y su condición forman la unidad publicable: no se separan.
    const texto = clean(r.texto_es) || clean(r.texto);
    if (!texto) fail(`${where}: falta el texto`);
    const url = clean(r.url) ? checkUrl(r.url, where) : null;
    const fecha = clean(r.fecha_consulta) ? checkFecha(r.fecha_consulta, where) : null;
    if (!url || !fecha) fail(`${where}: una afirmación publicable necesita fuente y fecha`);
    if (afirmaciones.some((a) => a.id === clean(r.id))) fail(`${where}: id repetido`);
    afirmaciones.push({
      id: clean(r.id),
      texto,
      /** Alcance bajo el que la afirmación es cierta. Va pegada al texto. */
      condicion: clean(r["condición"]) || clean(r.condicion),
      fuente: clean(r.fuente),
      url,
      urlAdicional: clean(r.url_adicional) ? checkUrl(r.url_adicional, where) : null,
      fecha,
      orden: afirmaciones.length + 1,
    });
  }

  /* --- huecos declarados: lo que falta verificar --- */
  const pendientes = [];
  for (const r of readCsv("pendientes.csv")) {
    const where = `pendientes.csv:${r.__row}`;
    if (!/^[a-z0-9_]+$/.test(r.id)) {
      fail(`${where}: "${r.id}" no es un identificador en minúsculas con guion bajo`);
      continue;
    }
    if (pendientes.includes(r.id)) fail(`${where}: "${r.id}" está repetido`);
    pendientes.push(r.id);
  }

  /* --- comisión de pagos declarada por MESAPAY --- */
  //
  // Es un dato propio, no una tarifa con fuente pública: se publica
  // rotulado como declaración y con su fecha. Los conceptos que MESAPAY no
  // ha comunicado (IVA, cargo fijo, otras franquicias, crédito o débito,
  // plazo de abono) llegan como `pendiente_confirmar` y se publican como
  // pendientes; nunca se rellenan ni se infieren.
  const PENDIENTE = "pendiente_confirmar";
  // Hoy no hay precio propio; cuando lo haya, saldrá de su propio CSV.
  const mesapayPrecios = null;
  let comisionMesapay = null;
  for (const r of readCsv("mesapay_comision.csv", { opcional: true })) {
    const where = `mesapay_comision.csv:${r.__row}`;
    if (comisionMesapay) {
      fail(`${where}: sólo se admite una declaración de comisión de MESAPAY`);
      continue;
    }
    const tasa = decimal(r.tasa_porcentual, where, { required: true });
    if (!clean(r.canal)) fail(`${where}: falta el canal de la declaración`);
    if (!clean(r.franquicias_declaradas)) fail(`${where}: falta qué franquicias cubre`);
    if (!clean(r.fuente)) fail(`${where}: falta de quién y de cuándo es la declaración`);
    const fecha = checkFecha(r.fecha_declaracion, where);
    const pendientes = [
      ["iva", r.iva_sobre_comision],
      ["fijo", r.tarifa_fija_por_transaccion],
      ["otrasFranquicias", r.otras_franquicias],
      ["creditoDebito", r.aplicacion_a_credito_y_debito],
      ["plazoAbono", r.plazo_abono],
    ]
      .filter(([, v]) => clean(v) === PENDIENTE)
      .map(([k]) => k);
    // Un campo que no está pendiente y tampoco trae valor no se publica.
    for (const [campo, valor] of [
      ["iva_sobre_comision", r.iva_sobre_comision],
      ["tarifa_fija_por_transaccion", r.tarifa_fija_por_transaccion],
      ["otras_franquicias", r.otras_franquicias],
      ["aplicacion_a_credito_y_debito", r.aplicacion_a_credito_y_debito],
      ["plazo_abono", r.plazo_abono],
    ]) {
      if (!clean(valor)) fail(`${where}: ${campo} vacío; escribe «${PENDIENTE}» o el dato`);
    }
    comisionMesapay = {
      canal: clean(r.canal),
      franquicias: clean(r.franquicias_declaradas),
      tasa,
      fecha,
      fuente: clean(r.fuente),
      /** Conceptos que MESAPAY todavía no ha comunicado. */
      pendientes,
    };
  }

  /* --- comisiones de pago --- */
  //
  // Dos cosas distintas en el mismo archivo, y así se publican:
  //   · tarifas comerciales: lo que el proveedor publica en su propia página;
  //   · observaciones del reporte regulatorio de Credibanco: la comisión
  //     promedio ponderada que cada entidad reportó para un trimestre, una
  //     red, un producto y un segmento. No es una tarifa ofrecida y no se
  //     promedia ni se ordena como ranking.
  const comisionesMap = new Map();
  const comisionesExcluidas = [];
  const reportes = [];
  for (const r of readCsv("comisiones_pago.csv")) {
    const where = `comisiones_pago.csv:${r.__row} (${r.proveedor})`;
    const tipoFila = clean(r.tipo_fila);
    const esReporte = /^reporte de /.test(tipoFila);
    const fecha = clean(r.fecha_consulta) ? checkFecha(r.fecha_consulta, where) : null;
    const url = clean(r.url) ? checkUrl(r.url, where) : null;
    if (clean(r.verificacion) && !VERIFICACION.includes(clean(r.verificacion))) {
      fail(`${where}: verificacion "${r.verificacion}" no es ${VERIFICACION.join("|")}`);
    }

    if (esReporte) {
      // Una observación del Excel: entidad + hoja la identifican.
      for (const campo of [
        "banco_reportante",
        "red",
        "producto",
        "segmento",
        "periodo_reporte",
        "metrica",
        "hoja",
        "celdas_credito",
        "celdas_debito",
      ]) {
        if (!clean(r[campo])) fail(`${where}: la observación del reporte no identifica ${campo}`);
      }
      if (!url || !fecha) fail(`${where}: la observación del reporte necesita fuente y fecha`);
      reportes.push({
        tipo: tipoFila,
        entidad: clean(r.proveedor),
        bancoReportante: clean(r.banco_reportante),
        red: clean(r.red),
        producto: clean(r.producto),
        segmento: clean(r.segmento),
        periodo: clean(r.periodo_reporte),
        metrica: clean(r.metrica),
        hoja: clean(r.hoja),
        celdasCredito: clean(r.celdas_credito),
        celdasDebito: clean(r.celdas_debito),
        credito: {
          min: clean(r.min_credito),
          max: clean(r.max_credito),
          promedio: clean(r.prom_credito),
        },
        debito: {
          min: clean(r.min_debito),
          max: clean(r.max_debito),
          promedio: clean(r.prom_debito),
        },
        notas: clean(r.notas),
        url,
        fecha,
      });
      continue;
    }

    const excluido = COMISIONES_NO_PUBLICADAS.find((x) => fold(r.proveedor).startsWith(x.prefijo));
    if (excluido) {
      if (!comisionesExcluidas.some((e) => e.proveedor === clean(r.proveedor))) {
        comisionesExcluidas.push({ proveedor: clean(r.proveedor), motivo: excluido.motivo });
      }
      continue;
    }
    const c = byNombre.get(clean(r.proveedor));
    if (!c) {
      fail(
        `${where}: "${r.proveedor}" no está en competidores.csv. Si es una ` +
          `observación de un reporte regulatorio, márcala con tipo_fila ` +
          `«reporte de banco» o «reporte de agregador»`,
      );
      continue;
    }
    if (clean(r.tasa_porcentual) && (!url || !fecha)) {
      fail(`${where}: una tarifa publicada necesita fuente y fecha`);
    }
    const key = c.id;
    if (!comisionesMap.has(key)) {
      comisionesMap.set(key, { competidorId: c.id, proveedor: c.nombre, filas: [] });
    }
    if (clean(r.tarifa_fija) && (!url || !fecha)) {
      fail(`${where}: una tarifa fija publicada necesita fuente y fecha`);
    }
    comisionesMap.get(key).filas.push({
      tipo: tipoFila,
      pais: clean(r.pais),
      /** Igual que en precios: la elegibilidad es del canal, no del proveedor. */
      enWeb: esDeColombia(r.pais),
      /** Un cargo del software no es una comisión del procesador. */
      esCargoSoftware: /software/i.test(tipoFila),
      canal: clean(r.canal_o_plan),
      medio: clean(r.medio_de_pago),
      tasa: clean(r.tasa_porcentual),
      fijo: clean(r.tarifa_fija),
      monedaFija: clean(r.moneda_fija),
      hardware: clean(r.costo_equipo_hardware),
      // Lo que el proveedor DECLARA sobre impuestos. El estudio no añade
      // ninguno: la tasa se publica tal como está.
      iva: clean(r.iva_segun_proveedor) || clean(r.iva_sobre_comision),
      plazoAbono: clean(r.plazo_abono),
      retenciones: clean(r.retenciones_ley),
      citaTextual: clean(r.cita_textual),
      url,
      fecha,
      nivelFuente: clean(r.nivel_fuente) || "primaria",
      notas: clean(r.notas),
      verificacion: clean(r.verificacion),
    });
  }

  const comisiones = [...comisionesMap.values()].map((p) => {
    const c = competidores.find((x) => x.id === p.competidorId);
    return { ...p, grupo: c?.grupo ?? null, costos: c?.costos ?? {} };
  });

  /* --- resumen calculado (los hallazgos de la página salen de acá) --- */
  // `en_web` del conjunto publicable decide qué fichas van en la página.
  const web = competidores.filter((c) => c.enWeb);
  const enumIds = [...taxById.values()].filter((f) => f.tipo === "enum").map((f) => f.id);

  const contarCeldas = (lista) => {
    const out = { total: 0, si: 0, parcial: 0, no: 0, no_verificado: 0 };
    for (const c of lista) {
      for (const id of enumIds) {
        const cell = c.funcionalidades[id];
        if (!cell) continue;
        out.total++;
        out[cell.valor] = (out[cell.valor] ?? 0) + 1;
      }
    }
    return out;
  };

  /**
   * Cobertura del propio estudio por bloque: cuántas celdas quedaron
   * acreditadas (sí/parcial/no con fuente) y cuántas sin documentación
   * pública. Describe el trabajo hecho, no compara competidores.
   */
  const coberturaBloques = bloques.map((b) => {
    const ids = b.funcionalidades.filter((f) => f.tipo === "enum").map((f) => f.id);
    let acreditadas = 0;
    let noVerificadas = 0;
    for (const c of web) {
      for (const id of ids) {
        if (c.funcionalidades[id]?.valor === "no_verificado") noVerificadas++;
        else acreditadas++;
      }
    }
    return {
      bloque: b.id,
      funcionalidades: ids.length,
      competidores: web.length,
      celdas: web.length * ids.length,
      acreditadas,
      noVerificadas,
    };
  });

  /** Cuántos ejemplos de costo y cuántas filas sin cifra hay por perfil. */
  const costosPorPerfil = {};
  for (const p of perfilIds) {
    const filas = web.map((c) => c.costos[p]).filter(Boolean);
    costosPorPerfil[p] = {
      ejemplos: filas.filter((x) => x.esEjemplo).length,
      noCalculables: filas.filter((x) => !x.esEjemplo).length,
    };
  }

  // Matriz destacada: funcionalidades marcadas como prioritarias y los
  // competidores de la página que llegan al umbral de celdas acreditadas.
  // Se deriva de los datos, nunca de una lista de nombres.
  const idsPrioritarios = [...taxById.values()]
    .filter((f) => f.tipo === "enum" && f.prioritaria)
    .map((f) => f.id);
  const acreditadasEn = (c, ids) =>
    ids.filter((id) => {
      const v = c.funcionalidades[id]?.valor;
      return v && v !== "no_verificado";
    }).length;
  const destacados = web
    .filter((c) => acreditadasEn(c, idsPrioritarios) >= umbralDestacada)
    .map((c) => c.id);

  const resumen = {
    competidoresIncluidos: competidores.length,
    competidoresWeb: web.length,
    competidoresReferencia: competidores.length - web.length,
    descartados: descartados.length,
    celdasWeb: contarCeldas(web),
    celdasTodas: contarCeldas(competidores),
    mesapay: {
      si: enumIds.filter((id) => mesapayFuncs[id]?.valor === "si").length,
      parcial: enumIds.filter((id) => mesapayFuncs[id]?.valor === "parcial").length,
      no: enumIds.filter((id) => mesapayFuncs[id]?.valor === "no").length,
      total: enumIds.length,
    },
    coberturaBloques,
    costosPorPerfil,
    destacada: {
      umbral: umbralDestacada,
      funcionalidades: idsPrioritarios,
      competidores: destacados,
      celdas: destacados.length * idsPrioritarios.length,
      acreditadas: web
        .filter((c) => destacados.includes(c.id))
        .reduce((n, c) => n + acreditadasEn(c, idsPrioritarios), 0),
    },
  };

  /* --- fuentes (una entrada por URL, con su fecha de consulta) --- */
  const fuentesMap = new Map();
  const addFuente = (url, fecha) => {
    if (!url) return;
    const hit = fuentesMap.get(url);
    if (hit) {
      hit.usos++;
      if (fecha && (!hit.fecha || fecha > hit.fecha)) hit.fecha = fecha;
      return;
    }
    fuentesMap.set(url, { url, fecha: fecha ?? null, usos: 1 });
  };
  for (const c of competidores) {
    addFuente(c.urlOficial, c.fechaConsulta);
    c.fuentesFicha.forEach((u) => addFuente(u, c.fechaConsulta));
    for (const p of c.planes) {
      addFuente(p.url, p.fecha);
      addFuente(p.urlAdicional, p.fecha);
      Object.values(p.fuentesPorCampo).forEach((u) => addFuente(u, p.fecha));
    }
    for (const x of Object.values(c.costos)) {
      addFuente(x.url, x.fecha);
      addFuente(x.urlAdicional, x.fecha);
      Object.values(x.fuentesPorCampo).forEach((u) => addFuente(u, x.fecha));
    }
    for (const x of Object.values(c.funcionalidades)) {
      addFuente(x.url, x.fecha);
      addFuente(x.urlAdicional, x.fecha);
      // Una consulta sin fecha propia se fecha con la revisión de su celda:
      // el índice de fuentes exige fecha y no se inventa ninguna.
      x.fuentesConsultadas.forEach((u) => addFuente(u, x.fecha ?? x.fechaRevision));
      Object.values(x.fuentesPorCampo).forEach((u) => addFuente(u, x.fecha ?? x.fechaRevision));
    }
  }
  comisiones.forEach((p) => p.filas.forEach((f) => addFuente(f.url, f.fecha)));
  reportes.forEach((r) => addFuente(r.url, r.fecha));
  for (const a of afirmaciones) {
    addFuente(a.url, a.fecha);
    addFuente(a.urlAdicional, a.fecha);
  }
  tasas.forEach((t) => addFuente(t.url, t.fecha));
  const fuentes = [...fuentesMap.values()]
    .sort((a, b) => a.url.localeCompare(b.url, "es"))
    // Número de referencia estable: el PDF cita «[12]» y el anexo lo resuelve.
    .map((f, i) => ({ ...f, ref: i + 1 }));

  // Publicar el estudio como verificado sin el precio de MESAPAY dejaría la
  // comparación coja justo en la columna propia. Es una decisión del dueño,
  // así que el compilador la exige antes de dejar marcar `verificado`.
  if (verificado && !mesapayPrecios) {
    fail(
      "meta.csv (verificado): no se puede marcar el estudio como verificado " +
        "mientras MESAPAY no publique su precio por plan",
    );
  }

  if (errors.length) {
    const err = new Error(`${errors.length} problema(s) en las fuentes del estudio`);
    err.problems = [...errors];
    throw err;
  }

  // ¿El conjunto de datos ya es el verificado? Se reconoce por las columnas
  // que sólo trae el publicable. Mientras sea provisional, la página y el PDF
  // lo dicen: no se publica una cifra verificada que nadie verificó.
  // El conjunto publicable trae la capa del servicio y las condiciones de
  // cada ejemplo, y un catálogo de afirmaciones con fuente. Si falta algo de
  // eso, los CSV todavía son los del levantamiento inicial.
  const costoCols = columnas.get("costo_total.csv") ?? [];
  const provisional =
    !costoCols.includes("capa") ||
    !costoCols.includes("condiciones") ||
    !(columnas.get("afirmaciones.csv") ?? []).length;

  return {
    version: 1,
    verificado,
    provisional,
    fechaCorte,
    tasas,
    perfiles,
    bloques,
    competidores,
    mesapay: {
      funcionalidades: mesapayFuncs,
      // El precio por plan lo fija el dueño cuando vea los costos de la
      // competencia. Mientras sea null, la página y el PDF no muestran
      // tarifa ni ejemplos de costo propios: añadirlo será un cambio de
      // datos, no de código.
      precios: null,
      /** Declaración propia de la comisión del datáfono, o null. */
      comisionPagos: comisionMesapay,
    },
    comisiones: { proveedores: comisiones, excluidas: comisionesExcluidas, reportes },
    // Hallazgos publicables. Vienen redactados y con fuente; el estudio no
    // deriva ni redacta titulares sobre competidores.
    afirmaciones,
    // Temas que el estudio declara abiertos: el texto de cada uno vive en los
    // catálogos (`comparativa.pendientes.<id>`), en los tres idiomas.
    pendientes,
    descartados,
    resumen,
    fuentes,
  };
}

/* ------------------------------- CLI ------------------------------- */

function main() {
  const check = argv.includes("--check");
  let estudio;
  try {
    estudio = buildEstudio();
  } catch (e) {
    console.error(`✗ ${e.message}`);
    for (const p of e.problems ?? []) console.error(`  · ${p}`);
    if (!e.problems) console.error(e.stack);
    process.exit(1);
  }
  const json = `${JSON.stringify(estudio, null, 2)}\n`;
  if (check) {
    let actual = null;
    try {
      actual = readFileSync(OUT, "utf8");
    } catch {
      console.error(`✗ Falta ${OUT}: corre \`node scripts/build-competencia.mjs\`.`);
      process.exit(1);
    }
    if (actual !== json) {
      console.error(
        "✗ src/content/competencia/estudio.json no corresponde a los CSV de fuentes/.\n" +
          "  Corre `node scripts/build-competencia.mjs` y vuelve a probar.",
      );
      process.exit(1);
    }
    console.log(
      `estudio.json al día: ${estudio.competidores.length} competidores, ` +
        `${estudio.resumen.celdasTodas.total} celdas, ${estudio.fuentes.length} fuentes` +
        `${estudio.verificado ? "" : " · BORRADOR (verificado: false)"}`,
    );
    return;
  }
  mkdirSync(CONTENT, { recursive: true });
  writeFileSync(OUT, json);
  console.log(
    `✓ ${OUT}\n` +
      `  ${estudio.competidores.length} competidores (${estudio.resumen.competidoresWeb} en la web, ` +
      `${estudio.resumen.competidoresReferencia} de referencia), ` +
      `${estudio.resumen.celdasTodas.total} celdas de funcionalidad, ` +
      `${estudio.fuentes.length} fuentes.\n` +
      `  verificado: ${estudio.verificado ? "sí" : "NO — la página sale con noindex y el PDF con marca de BORRADOR"}`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
