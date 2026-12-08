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
 *   - un costo «calculable» no cuadra con la suma de su desglose;
 *   - un costo «no calculable» no explica el motivo;
 *   - un nombre de competidor de un CSV no existe en competidores.csv;
 *   - la nota pública de MESAPAY filtra una ruta de código interna.
 *
 * El guardarraíl de vitest (src/content/competencia/competencia.test.ts)
 * corre este mismo script con --check, así que un CSV roto o un JSON viejo
 * rompen el build antes de publicarse.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const CONTENT = join(ROOT, "src/content/competencia");
const FUENTES = join(CONTENT, "fuentes");
const OUT = join(CONTENT, "estudio.json");

const VALORES = ["si", "parcial", "no", "no_verificado"];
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

function readCsv(name) {
  const rows = parseCsv(readFileSync(join(FUENTES, name), "utf8"));
  const [header, ...body] = rows;
  const cols = header.map((h) => h.trim());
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

function checkFecha(value, where) {
  if (!ISO_DATE.test(value)) {
    fail(`${where}: fecha de consulta "${value}" no es AAAA-MM-DD`);
    return null;
  }
  return value;
}

function checkUrl(value, where) {
  if (!/^https?:\/\//.test(value)) {
    fail(`${where}: falta la URL de la fuente (valor: "${value}")`);
    return null;
  }
  return value;
}

/** Entero en pesos; "" y "no calculable" → null. */
function money(value, where, { required = false } = {}) {
  const raw = (value ?? "").trim();
  if (raw === "" || /^no\b/i.test(raw)) {
    if (required) fail(`${where}: se esperaba una cifra en pesos y vino "${raw}"`);
    return null;
  }
  const n = Number(raw.replace(/[$\s.]/g, "").replace(/,/g, ""));
  if (!Number.isFinite(n)) {
    fail(`${where}: "${raw}" no es una cifra en pesos`);
    return null;
  }
  return Math.round(n);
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
/** Minúsculas sin tildes — para comparar nombres sin depender de la redacción. */
const fold = (s) =>
  clean(s)
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "");
/** Lista de URLs separadas por " | " (columna `fuentes_ficha`). */
const urlList = (s) =>
  clean(s)
    .split("|")
    .map((u) => u.trim())
    .filter((u) => /^https?:\/\//.test(u));

/* ------------------------------ build ------------------------------ */

export function buildEstudio() {
  errors.length = 0;

  /* --- meta y tasas --- */
  const metaRows = readCsv("meta.csv");
  const meta = {};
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
  const fechaCorte = checkFecha(clean(meta.fecha_corte), "meta.csv (fecha_corte)");
  if (!["si", "no"].includes(clean(meta.verificado))) {
    fail(`meta.csv (verificado): se esperaba "si" o "no" y vino "${meta.verificado}"`);
  }
  const verificado = clean(meta.verificado) === "si";

  /* --- taxonomía --- */
  const taxRows = readCsv("taxonomia.csv");
  const bloquesMap = new Map();
  const taxById = new Map();
  for (const r of taxRows) {
    const where = `taxonomia.csv:${r.__row}`;
    if (!["enum", "texto"].includes(r.tipo)) fail(`${where}: tipo "${r.tipo}" no es enum|texto`);
    if (taxById.has(r.id)) fail(`${where}: la funcionalidad ${r.id} está repetida`);
    const f = { id: r.id, nombre: r.nombre, tipo: r.tipo, bloque: r.bloque };
    taxById.set(r.id, f);
    if (!bloquesMap.has(r.bloque)) {
      bloquesMap.set(r.bloque, { id: r.bloque, nombre: r.bloque_nombre, funcionalidades: [] });
    }
    bloquesMap.get(r.bloque).funcionalidades.push({ id: f.id, nombre: f.nombre, tipo: f.tipo });
  }
  const bloques = [...bloquesMap.values()];
  const TOTAL_CELDAS = taxById.size;

  /* --- perfiles --- */
  const perfiles = readCsv("perfiles.csv").map((r) => {
    const where = `perfiles.csv:${r.__row}`;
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
    if (!["directo", "parcial", "referencia"].includes(r.clasificacion)) {
      fail(`${where}: clasificacion "${r.clasificacion}" no es directo|parcial|referencia`);
    }
    for (const [campo, valor] of [
      ["opera_colombia", r.opera_colombia],
      ["opera_mexico", r.opera_mexico],
    ]) {
      if (!["si", "no", "parcial", "no_verificado"].includes(valor)) {
        fail(`${where}: ${campo} "${valor}" no es si|no|parcial|no_verificado`);
      }
    }
    const c = {
      id: r.competidor_id,
      nombre: r.nombre,
      razonSocial: clean(r.razon_social),
      grupo,
      clasificacion: r.clasificacion,
      operaColombia: r.opera_colombia,
      operaMexico: r.opera_mexico,
      paisOrigen: clean(r.pais_origen),
      paisesOperacion: clean(r.paises_operacion),
      segmento: clean(r.segmento_objetivo),
      mensajePrincipal: clean(r.mensaje_principal),
      urlOficial: checkUrl(r.url_oficial, where),
      fuentesFicha: urlList(r.fuentes_ficha),
      fechaConsulta: checkFecha(r.fecha_consulta, where),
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

  /* --- precios (planes publicados) --- */
  for (const r of readCsv("precios.csv")) {
    const where = `precios.csv:${r.__row} (${r.competidor} / ${r.plan})`;
    const c = resolve(r.competidor, where);
    if (!c) continue;
    const publicado = !/^no publicado/i.test(clean(r.precio)) && clean(r.precio) !== "";
    const precio = publicado ? money(r.precio, where, { required: true }) : null;
    const fecha = checkFecha(r.fecha_consulta, where);
    // Toda cifra publicada necesita URL y fecha de consulta.
    const url = checkUrl(r.url, where);
    if (precio !== null && (!url || !fecha)) {
      fail(`${where}: precio publicado sin URL o sin fecha de consulta`);
    }
    if (!["primaria", "secundaria"].includes(r.nivel_fuente)) {
      fail(`${where}: nivel_fuente "${r.nivel_fuente}" no es primaria|secundaria`);
    }
    c.planes.push({
      plan: clean(r.plan),
      pais: clean(r.pais),
      precio,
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
      fecha,
      nivelFuente: r.nivel_fuente,
      notas: clean(r.notas),
    });
  }

  /* --- costo total por perfil --- */
  for (const r of readCsv("costo_total.csv")) {
    const where = `costo_total.csv:${r.__row} (${r.competidor} / ${r.perfil})`;
    const c = resolve(r.competidor, where);
    if (!c) continue;
    if (!perfilIds.includes(r.perfil)) {
      fail(`${where}: perfil "${r.perfil}" no está en perfiles.csv`);
      continue;
    }
    if (!["si", "no"].includes(r.calculable)) {
      fail(`${where}: calculable "${r.calculable}" no es si|no`);
    }
    const calculable = r.calculable === "si";
    const software = money(r.software_cop, where);
    const documentos = money(r.documentos_dian_cop, where);
    const variable = money(r.comisiones_pago_cop, where);
    const hardware = money(r.hardware_amort_24m_cop, where);
    const total = calculable ? money(r.costo_total_mensual_cop, where, { required: true }) : null;
    const cota = money(r.cota_minima_o_referencia_cop, where);
    const fecha = checkFecha(r.fecha_consulta, where);
    const url = checkUrl(r.url_fuente, where);
    if (!clean(r.desglose)) fail(`${where}: falta el desglose`);
    if (calculable) {
      const suma = (software ?? 0) + (documentos ?? 0) + (variable ?? 0) + (hardware ?? 0);
      if (total !== null && suma !== total) {
        fail(
          `${where}: el costo calculable ${total} no cuadra con su desglose ` +
            `(software ${software ?? 0} + documentos ${documentos ?? 0} + ` +
            `variable ${variable ?? 0} + hardware ${hardware ?? 0} = ${suma})`,
        );
      }
    } else if (!clean(r.motivo_no_calculable)) {
      fail(`${where}: costo «no calculable» sin motivo_no_calculable`);
    }
    if ((total !== null || cota !== null) && (!url || !fecha)) {
      fail(`${where}: cifra de costo sin URL o sin fecha de consulta`);
    }
    if (c.costos[r.perfil]) fail(`${where}: el perfil ${r.perfil} está repetido`);
    c.costos[r.perfil] = {
      calculable,
      total,
      cota,
      software,
      documentos,
      variable,
      hardware,
      ivaEstado: clean(r.iva_estado),
      plan: clean(r.plan_seleccionado),
      desglose: clean(r.desglose),
      supuestos: clean(r.supuestos),
      motivoNoCalculable: clean(r.motivo_no_calculable),
      url,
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
    const valor = clean(r.valor);
    if (tax.tipo === "enum") {
      if (!VALORES.includes(valor)) {
        fail(`${where}: valor "${valor}" no es ${VALORES.join("|")}`);
      }
    } else if (!valor) {
      fail(`${where}: ${r.funcionalidad_id} es de texto libre y vino vacío`);
    }
    const fecha = checkFecha(r.fecha_consulta, where);
    const url = checkUrl(r.url, where);
    if (c.funcionalidades[r.funcionalidad_id]) {
      fail(`${where}: la celda ${r.funcionalidad_id} está repetida`);
    }
    c.funcionalidades[r.funcionalidad_id] = {
      valor,
      evidencia: clean(r.evidencia),
      url,
      fecha,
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
    for (const p of perfilIds) {
      if (!c.costos[p]) fail(`costo_total.csv: a ${c.nombre} le falta el perfil ${p}`);
    }
    if (!c.planes.length) fail(`precios.csv: ${c.nombre} no tiene ninguna fila de plan`);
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
    if (/\b(src|prisma|node_modules)\//.test(r.nota) || /\.tsx?\b/.test(r.nota)) {
      fail(`${where}: la nota pública filtra una ruta de código interna`);
    }
    if (mesapayFuncs[r.id]) fail(`${where}: la celda ${r.id} está repetida`);
    mesapayFuncs[r.id] = { valor: r.valor, nota: clean(r.nota) };
  }
  for (const id of taxById.keys()) {
    if (!mesapayFuncs[id]) fail(`mesapay_funcionalidades.csv: falta la celda ${id}`);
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

  /* --- comisiones de pago --- */
  const comisionesMap = new Map();
  const comisionesExcluidas = [];
  for (const r of readCsv("comisiones_pago.csv")) {
    const where = `comisiones_pago.csv:${r.__row} (${r.proveedor})`;
    const excluido = COMISIONES_NO_PUBLICADAS.find((x) => fold(r.proveedor).startsWith(x.prefijo));
    if (excluido) {
      if (!comisionesExcluidas.some((e) => e.proveedor === clean(r.proveedor))) {
        comisionesExcluidas.push({ proveedor: clean(r.proveedor), motivo: excluido.motivo });
      }
      continue;
    }
    const c = byNombre.get(clean(r.proveedor));
    const fecha = checkFecha(r.fecha_consulta, where);
    const url = checkUrl(r.url, where);
    if (!clean(r.tasa_porcentual)) fail(`${where}: falta la tasa`);
    if (!["primaria", "secundaria"].includes(r.nivel_fuente)) {
      fail(`${where}: nivel_fuente "${r.nivel_fuente}" no es primaria|secundaria`);
    }
    // Un proveedor sin ficha de competidor no se publica en silencio.
    if (!c) {
      fail(
        `${where}: "${r.proveedor}" no está en competidores.csv ni en la lista de ` +
          `proveedores no publicados de scripts/build-competencia.mjs`,
      );
      continue;
    }
    const key = c.id;
    if (!comisionesMap.has(key)) {
      comisionesMap.set(key, { competidorId: c.id, proveedor: c.nombre, filas: [] });
    }
    comisionesMap.get(key).filas.push({
      canal: clean(r.canal_o_plan),
      medio: clean(r.medio_de_pago),
      tasa: clean(r.tasa_porcentual),
      fijo: clean(r.tarifa_fija),
      monedaFija: clean(r.moneda_fija),
      iva: clean(r.iva_sobre_comision),
      plazoAbono: clean(r.plazo_abono),
      retenciones: clean(r.retenciones_ley),
      citaTextual: clean(r.cita_textual),
      url,
      fecha,
      nivelFuente: r.nivel_fuente,
      notas: clean(r.notas),
    });
  }
  const comisiones = [...comisionesMap.values()].map((p) => {
    const c = competidores.find((x) => x.id === p.competidorId);
    return { ...p, grupo: c?.grupo ?? null, costos: c?.costos ?? {} };
  });

  /* --- resumen calculado (los hallazgos de la página salen de acá) --- */
  const web = competidores.filter((c) => c.clasificacion !== "referencia");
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

  /** Cobertura «sí» por bloque y por grupo de proveedor. */
  const coberturaBloques = bloques.map((b) => {
    const ids = b.funcionalidades.filter((f) => f.tipo === "enum").map((f) => f.id);
    const porGrupo = {};
    for (const grupo of ["pos", "qr", "pagos"]) {
      const lista = web.filter((c) => c.grupo === grupo);
      let si = 0;
      for (const c of lista) for (const id of ids) if (c.funcionalidades[id]?.valor === "si") si++;
      porGrupo[grupo] = {
        competidores: lista.length,
        celdas: lista.length * ids.length,
        si,
      };
    }
    let mesapaySi = 0;
    for (const id of ids) if (mesapayFuncs[id]?.valor === "si") mesapaySi++;
    return { bloque: b.id, funcionalidades: ids.length, porGrupo, mesapaySi };
  });

  /** Costos del software (grupos 1 y 2) y de los pagos (grupo 3), por perfil. */
  const rango = (lista, perfil) => {
    const totales = lista
      .map((c) => c.costos[perfil])
      .filter((x) => x && x.calculable && x.total !== null)
      .map((x) => x.total);
    const cotas = lista
      .map((c) => c.costos[perfil])
      .filter((x) => x && !x.calculable && x.cota !== null)
      .map((x) => x.cota);
    return {
      calculables: totales.length,
      noCalculables: lista.length - totales.length,
      min: totales.length ? Math.min(...totales) : null,
      max: totales.length ? Math.max(...totales) : null,
      minConCotas: [...totales, ...cotas].length ? Math.min(...totales, ...cotas) : null,
    };
  };
  const softwareWeb = web.filter((c) => c.grupo !== "pagos");
  const pagosWeb = web.filter((c) => c.grupo === "pagos");
  const costosPorPerfil = {};
  for (const p of perfilIds) {
    costosPorPerfil[p] = { software: rango(softwareWeb, p), pagos: rango(pagosWeb, p) };
  }

  /**
   * Brecha entre el precio de portada (el plan publicado más barato) y el
   * piso verificable del mismo proveedor en el mismo perfil. Se elige por
   * cálculo —la brecha mayor— y no a dedo, para que siga siendo cierto
   * cuando cambien los CSV.
   *
   * Sólo se miran los perfiles de UNA sede: comparar el precio de un local
   * contra el costo de tres sería contar tres veces la misma tarifa y la
   * comparación no diría nada sobre la letra chica, que es el punto.
   */
  const perfilesUnaSede = perfiles.filter((p) => p.sedes === 1).map((p) => p.id);
  const brechas = [];
  for (const c of softwareWeb) {
    const publicados = c.planes
      .map((p) => p.precioCopEquiv ?? p.precio)
      .filter((v) => typeof v === "number" && v > 0);
    if (!publicados.length) continue;
    const portada = Math.min(...publicados);
    for (const p of perfilesUnaSede) {
      const costo = c.costos[p];
      const piso = costo?.calculable ? costo.total : costo?.cota;
      if (typeof piso !== "number" || piso <= portada) continue;
      brechas.push({
        competidorId: c.id,
        nombre: c.nombre,
        perfil: p,
        portada,
        piso,
        veces: piso / portada,
        calculable: !!costo.calculable,
        plan: costo.plan,
        motivo: costo.motivoNoCalculable,
        url: costo.url,
      });
    }
  }
  brechas.sort((a, b) => b.veces - a.veces);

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
    brechaPortada: brechas[0] ?? null,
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
    c.planes.forEach((p) => addFuente(p.url, p.fecha));
    Object.values(c.costos).forEach((x) => addFuente(x.url, x.fecha));
    Object.values(c.funcionalidades).forEach((x) => addFuente(x.url, x.fecha));
  }
  comisiones.forEach((p) => p.filas.forEach((f) => addFuente(f.url, f.fecha)));
  tasas.forEach((t) => addFuente(t.url, t.fecha));
  const fuentes = [...fuentesMap.values()].sort((a, b) => a.url.localeCompare(b.url, "es"));

  if (errors.length) {
    const err = new Error(`${errors.length} problema(s) en las fuentes del estudio`);
    err.problems = [...errors];
    throw err;
  }

  return {
    version: 1,
    verificado,
    fechaCorte,
    tasas,
    perfiles,
    bloques,
    competidores,
    mesapay: {
      funcionalidades: mesapayFuncs,
      // Los tiene sólo el dueño: la página y el PDF muestran el estado
      // «mensualidad fija por local, se cotiza en la demo» mientras sean null.
      precios: null,
      comisionPagos: null,
    },
    comisiones: { proveedores: comisiones, excluidas: comisionesExcluidas },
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
  const check = process.argv.includes("--check");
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
