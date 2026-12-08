#!/usr/bin/env node
/**
 * Arma el PDF del «Estudio de costos y funcionalidades de la competencia».
 *
 *   node scripts/build-competencia-pdf.mjs
 *   node scripts/build-competencia-pdf.mjs --out /tmp/prueba.pdf
 *   node scripts/build-competencia-pdf.mjs --html-only   (deja el HTML para depurar)
 *
 * Lee EXACTAMENTE el mismo `src/content/competencia/estudio.json` que la
 * página /comparativa, arma una plantilla de impresión A4 y la imprime con
 * el Chromium de Playwright.
 *
 * Por qué una plantilla propia y no la ruta /comparativa: así el PDF se
 * regenera sin levantar la app, sin base de datos y sin variables de
 * entorno —sólo `node` y el Chromium ya instalado—, y el documento se puede
 * componer para papel (portada, resumen ejecutivo, anexos, encabezado
 * repetido y numeración) sin ensuciar la página web. La fuente de datos es
 * la misma, así que no hay dos verdades.
 *
 * Mientras `estudio.verificado` sea false, la portada y el pie de cada
 * página llevan la marca «BORRADOR — datos en verificación». El script la
 * quita solo cuando ese campo pase a true.
 */
import { mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const ESTUDIO = JSON.parse(
  readFileSync(join(ROOT, "src/content/competencia/estudio.json"), "utf8"),
);

const args = process.argv.slice(2);
const htmlOnly = args.includes("--html-only");
const outArg = args.indexOf("--out");
const OUT = resolve(
  outArg >= 0 && args[outArg + 1]
    ? args[outArg + 1]
    : join(ROOT, "public/comparativa/MESAPAY-estudio-competencia-2026-12.pdf"),
);
const HTML_PORTADA = join(ROOT, ".competencia-portada.html");
const HTML_CUERPO = join(ROOT, ".competencia-cuerpo.html");

const BORRADOR = !ESTUDIO.verificado;
const MARCA_BORRADOR = "BORRADOR — datos en verificación";

/* ----------------------------- formateo ----------------------------- */

// Misma convención que src/lib/format.ts: miles «,» y decimales «.».
const grupos = new Intl.NumberFormat("en-US");
const cop = (pesos) => (typeof pesos === "number" ? `$${grupos.format(Math.round(pesos))}` : "—");
const nf = (n, dec = 0) =>
  new Intl.NumberFormat("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec }).format(n);
const pct = (ratio) => `${nf(ratio * 100, 1)} %`;
const fechaLarga = (iso) =>
  iso
    ? new Intl.DateTimeFormat("es-CO", { dateStyle: "long", timeZone: "UTC" }).format(
        new Date(`${iso}T12:00:00Z`),
      )
    : "—";

const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/* ----------------------------- el estudio ----------------------------- */

const VALOR_LABEL = { si: "Sí", parcial: "Parcial", no: "No", no_verificado: "No verificado" };
const GLIFO = { si: "●", parcial: "◐", no: "○", no_verificado: "–" };
const BLOQUES = {
  A: "Comensal",
  B: "Salón y servicio",
  C: "Cocina y bar",
  D: "Caja y cobro",
  E: "Fiscal",
  F: "Inventario y costos",
  G: "Administración y plataforma",
};
const PERFIL_NOMBRE = { P1: "Pequeño", P2: "Mediano", P3: "Grupo" };
const RATE_LABEL = {
  trm_usd_cop: "Dólar estadounidense",
  tasa_mxn_cop: "Peso mexicano",
  tasa_uf_cop: "Unidad de Fomento de Chile",
};
const PENDIENTE_TEXTO = {
  efecto_retenciones_sobre_pagos:
    "El efecto de la retención en la fuente, el ReteICA y el ReteIVA sobre los pagos con tarjeta, que depende del régimen de cada restaurante y de su municipio.",
  cotizaciones_no_publicadas:
    "Las tarifas de los proveedores que sólo cotizan por demo, que este estudio no solicitó.",
  tramos_documentos_electronicos:
    "Los tramos exactos de los complementos de documentos electrónicos que se publican como «desde» un valor.",
  iva_final_en_checkout:
    "Si el monto final en el checkout de cada proveedor incluye el IVA, cuando su tarjeta de precio no lo dice.",
};

const web = ESTUDIO.competidores.filter((c) => c.clasificacion !== "referencia");
const referencia = ESTUDIO.competidores.filter((c) => c.clasificacion === "referencia");
const software = web.filter((c) => c.grupo !== "pagos");
const pagos = web.filter((c) => c.grupo === "pagos");
const perfiles = ESTUDIO.perfiles.map((p) => p.id);
const enumIds = ESTUDIO.bloques.flatMap((b) =>
  b.funcionalidades.filter((f) => f.tipo === "enum").map((f) => f.id),
);
const textoFuncs = ESTUDIO.bloques.flatMap((b) => b.funcionalidades.filter((f) => f.tipo === "texto"));

const cifra = (costo) => {
  if (!costo) return null;
  if (costo.calculable && costo.total !== null) return costo.total;
  return costo.cota;
};
const porCosto = (perfil) => (a, b) => {
  const ca = cifra(a.costos[perfil]);
  const cb = cifra(b.costos[perfil]);
  if (ca === null && cb === null) return a.nombre.localeCompare(b.nombre, "es");
  if (ca === null) return 1;
  if (cb === null) return -1;
  return ca - cb;
};
const montoCelda = (costo) => {
  const v = cifra(costo);
  if (v === null) return '<span class="muted">Sin cifra publicada</span>';
  const cerrado = costo.calculable && costo.total !== null;
  return cerrado
    ? `<strong>${cop(v)}</strong>`
    : `<strong>desde ${cop(v)}</strong><br><span class="muted tiny">Sin total cerrado</span>`;
};
const componentes = (costo) =>
  [
    ["Suscripción", costo.software],
    ["Documentos electrónicos", costo.documentos],
    ["Cobro variable sobre ventas o pagos", costo.variable],
    ["Hardware, 24 meses", costo.hardware],
  ]
    .filter(([, v]) => typeof v === "number" && v > 0)
    .map(([k, v]) => `${k} ${cop(v)}`)
    .join(" · ");

/* ------------------------------ secciones ------------------------------ */

function portada() {
  return `
<section class="cover">
  <div class="cover-top">
    <p class="wordmark">MESAPAY</p>
    ${BORRADOR ? `<p class="draft-cover">${MARCA_BORRADOR}</p>` : ""}
  </div>
  <div class="cover-bottom">
    <p class="cover-kicker">Estudio de mercado</p>
    <h1>Costos y funcionalidades<br>de la competencia</h1>
    <p class="cover-sub">Software para restaurantes que opera en Colombia: costo mensual por perfil,
      comisiones de pago y ${enumIds.length + textoFuncs.length} funcionalidades, con la fuente y la
      fecha de consulta de cada dato.</p>
    <dl class="cover-meta">
      <dt>Fecha de corte</dt><dd>${fechaLarga(ESTUDIO.fechaCorte)}</dd>
      <dt>Alcance</dt><dd>${web.length} proveedores que operan en Colombia y ${referencia.length} de referencia internacional (anexo A)</dd>
      <dt>Fuentes</dt><dd>${ESTUDIO.fuentes.length} páginas oficiales de los proveedores (anexo B)</dd>
      <dt>Versión en línea</dt><dd>mesapay.co/comparativa</dd>
      <dt>Contacto</dt><dd>info@mesapay.co</dd>
    </dl>
    <p class="cover-note">Las marcas y los nombres de plan citados pertenecen a sus titulares. Este
      estudio no está asociado ni patrocinado por ellos, y no reproduce sus logos ni sus colores.
      Los precios y las condiciones pueden haber cambiado después de la fecha de corte.</p>
  </div>
</section>`;
}

function resumenEjecutivo() {
  const { resumen } = ESTUDIO;
  const celdas = resumen.celdasTodas;
  const brecha = resumen.brechaPortada;
  const filas = perfiles
    .map((p) => {
      const r = resumen.costosPorPerfil[p];
      const sw = r.software;
      const pg = r.pagos;
      return `<tr>
        <th scope="row">${p} · ${PERFIL_NOMBRE[p] ?? ""}</th>
        <td>${sw.min !== null ? `${cop(sw.min)} – ${cop(sw.max)}` : "—"}</td>
        <td>${sw.calculables} de ${sw.calculables + sw.noCalculables}</td>
        <td>${pg.min !== null ? `${cop(pg.min)} – ${cop(pg.max)}` : "—"}</td>
      </tr>`;
    })
    .join("");

  return `
<section class="page">
  <h2>Resumen ejecutivo</h2>
  <p>Este estudio compara, con fuentes públicas del ${fechaLarga(ESTUDIO.fechaCorte)}, el costo
    mensual y las funcionalidades de ${web.length} proveedores que operan en Colombia. Todo dato
    publicado lleva enlace y fecha de consulta; lo que no está publicado se declara como tal y no
    se estima.</p>

  <h3>El precio de portada no es la cuenta del mes</h3>
  <p>El costo mensual se arma con la suscripción del plan que cubre el perfil, los documentos
    electrónicos cuando se cobran aparte, los cobros variables sobre las ventas y el hardware
    obligatorio amortizado a 24 meses. Con esa regla, en varios proveedores el total no se puede
    cerrar porque falta una tarifa publicada.
    ${
      brecha
        ? `La diferencia mayor entre el plan publicado más barato de un proveedor y su piso
    verificable para un perfil va de ${cop(brecha.portada)} a ${cop(brecha.piso)} al mes:
    ${esc(brecha.nombre)}, perfil ${brecha.perfil}, con ${esc(brecha.plan)}.`
        : ""
    }</p>

  <h3>Procesar los pagos y licenciar el software son dos cuentas</h3>
  <table class="data">
    <caption>Rango del costo mensual con cifra cerrada, por perfil</caption>
    <thead><tr>
      <th scope="col">Perfil</th>
      <th scope="col">Software</th>
      <th scope="col">Con costo cerrado</th>
      <th scope="col">Procesamiento de pagos</th>
    </tr></thead>
    <tbody>${filas}</tbody>
  </table>
  <p class="tiny muted">El rango del software toma sólo los proveedores cuyo total se pudo cerrar.
    El de procesamiento corresponde a los proveedores de la capa de cobro, sobre las ventas
    digitales del mismo perfil, con IVA sobre la comisión cuando el proveedor lo declara.</p>

  <h3>Cada tipo de proveedor cubre bloques distintos</h3>
  <table class="data">
    <caption>Celdas en «sí» por bloque y tipo de proveedor</caption>
    <thead><tr>
      <th scope="col">Bloque</th>
      <th scope="col">POS y gestión</th>
      <th scope="col">Carta QR en mesa</th>
      <th scope="col">Capa de cobro</th>
      <th scope="col">MESAPAY</th>
    </tr></thead>
    <tbody>${ESTUDIO.resumen.coberturaBloques
      .map(
        (b) => `<tr>
        <th scope="row">${b.bloque} · ${BLOQUES[b.bloque] ?? ""}</th>
        <td>${b.porGrupo.pos.si} de ${b.porGrupo.pos.celdas}</td>
        <td>${b.porGrupo.qr.si} de ${b.porGrupo.qr.celdas}</td>
        <td>${b.porGrupo.pagos.si} de ${b.porGrupo.pagos.celdas}</td>
        <td>${b.mesapaySi} de ${b.funcionalidades}</td>
      </tr>`,
      )
      .join("")}</tbody>
  </table>

  <h3>La matriz se publica con sus huecos</h3>
  <p>De las ${nf(celdas.total)} celdas de funcionalidad, ${nf(celdas.si)} quedaron en «sí»,
    ${nf(celdas.parcial)} en «parcial», ${nf(celdas.no)} en «no» y ${nf(celdas.no_verificado)} en
    «no verificado» (${pct(celdas.no_verificado / celdas.total)}). Un «no» sólo se escribió cuando
    hay una fuente que lo dice; sin evidencia, la celda queda en «no verificado».</p>

  <h3>MESAPAY en el mismo cuadro</h3>
  <p>MESAPAY aparece como una columna más de la matriz, con sus ausencias a la vista:
    ${resumen.mesapay.si} funcionalidades en «sí», ${resumen.mesapay.parcial} en «parcial» y
    ${resumen.mesapay.no} en «no» de ${resumen.mesapay.total}. Su costo no entra en las tablas de
    precio: MESAPAY no publica tabla de precios y su mensualidad fija por local, según mesas y
    sedes, se cotiza en la demo. Su comisión de pagos tampoco se publica.</p>
</section>`;
}

function tablaCostos(perfil) {
  const p = ESTUDIO.perfiles.find((x) => x.id === perfil);
  const lista = [...software].sort(porCosto(perfil));
  const filas = lista
    .map(
      (c) => `<tr>
      <th scope="row">${esc(c.nombre)}<br><span class="tiny muted">${esc(c.costos[perfil].plan)}</span></th>
      <td class="num">${montoCelda(c.costos[perfil])}</td>
      <td class="detail">${esc(c.costos[perfil].desglose)}${
        componentes(c.costos[perfil]) ? `<br><span class="tiny muted">${componentes(c.costos[perfil])}</span>` : ""
      }${
        c.costos[perfil].calculable
          ? ""
          : `<br><span class="tiny">Por qué no se puede cerrar: ${esc(c.costos[perfil].motivoNoCalculable)}</span>`
      }<br><span class="tiny muted">IVA: ${esc(c.costos[perfil].ivaEstado)} · Fuente consultada el ${fechaLarga(
        c.costos[perfil].fecha,
      )}</span></td>
    </tr>`,
    )
    .join("");

  return `
<section class="page">
  <h2>Costo mensual del software — perfil ${perfil}, ${PERFIL_NOMBRE[perfil] ?? ""}</h2>
  <p class="tiny muted">${p.sedes} sede(s), ${p.mesas} mesas, ${p.cajas} cajas, ${p.usuarios} usuarios,
    ${p.kds} pantalla(s) de cocina, ${cop(p.ventasMesCop)} en ventas al mes,
    ${nf(p.transaccionesMes)} transacciones, ${nf(p.porcentajeDigital)} % con medio digital.
    No incluye comisiones de pago.</p>
  <table class="data">
    <caption>Costo mensual del software por proveedor en el perfil ${perfil}</caption>
    <thead><tr>
      <th scope="col" class="w-prov">Proveedor y plan considerado</th>
      <th scope="col" class="w-num">Al mes</th>
      <th scope="col">Desglose, supuestos y fuente</th>
    </tr></thead>
    <tbody>
      <tr class="mesapay">
        <th scope="row">MESAPAY<br><span class="tiny muted">Mensualidad fija por local, según mesas y sedes</span></th>
        <td class="num">Se cotiza en la demo</td>
        <td class="detail">MESAPAY no publica una tabla de precios. La propuesta se arma en la demo
          con el tamaño de la operación y los módulos que se van a usar. Sus funcionalidades, con
          sus «no» y sus «parcial», están en la matriz de este mismo documento.</td>
      </tr>
      ${filas}
    </tbody>
  </table>
</section>`;
}

function tablaComisiones() {
  const bloques = ESTUDIO.comisiones.proveedores
    .filter((p) => p.grupo === "pagos" && web.some((c) => c.id === p.competidorId))
    .map((p) => {
      const costos = perfiles
        .map((perfil) => {
          const c = cifra(p.costos[perfil]);
          return `<td class="num">${c === null ? "—" : cop(c)}</td>`;
        })
        .join("");
      const filas = p.filas
        .map(
          (f) => `<tr>
          <th scope="row">${esc(f.medio)}<br><span class="tiny muted">${esc(f.canal)}</span></th>
          <td class="num">${esc(f.tasa)}</td>
          <td class="num">${f.fijo === "0" || !f.fijo ? '<span class="muted">Sin tarifa fija</span>' : `${esc(f.fijo)} ${esc(f.monedaFija)}`}</td>
          <td class="tiny">${esc(f.iva)}</td>
          <td class="tiny">${esc(f.plazoAbono)}</td>
        </tr>`,
        )
        .join("");
      return `
      <h3>${esc(p.proveedor)}</h3>
      <table class="data compact">
        <caption>Comisiones publicadas de ${esc(p.proveedor)}</caption>
        <thead><tr>
          <th scope="col" class="w-prov">Medio de pago y canal</th>
          <th scope="col" class="w-num">Tasa</th>
          <th scope="col" class="w-num">Fijo</th>
          <th scope="col">IVA sobre la comisión</th>
          <th scope="col">Plazo de abono</th>
        </tr></thead>
        <tbody>${filas}</tbody>
      </table>
      <table class="data compact">
        <caption>Costo mensual de ${esc(p.proveedor)} por perfil</caption>
        <thead><tr><th scope="col">Costo mensual estimado</th>${perfiles
          .map((x) => `<th scope="col" class="w-num">${x}</th>`)
          .join("")}</tr></thead>
        <tbody><tr><th scope="row">${esc(p.proveedor)}</th>${costos}</tr></tbody>
      </table>`;
    })
    .join("");

  const excluidas = ESTUDIO.comisiones.excluidas
    .map((e) => `<p class="tiny">${esc(e.motivo)}</p>`)
    .join("");

  return `
<section class="page">
  <h2>Comisiones de pago</h2>
  <p>Las cobra quien procesa la tarjeta, no quien vende el software. Un restaurante paga las dos
    cosas, así que estas cifras no se suman a las de la sección anterior. El costo mensual se
    calcula sobre las ventas digitales de cada perfil, con el IVA sobre la comisión cuando el
    proveedor lo declara y el datáfono amortizado a 24 meses cuando es obligatorio.</p>
  <p class="tiny muted">MESAPAY no publica su comisión de pagos.</p>
  ${excluidas}
  ${bloques}
</section>`;
}

function matriz(lista, titulo, subtitulo) {
  const tablas = ESTUDIO.bloques
    .map((b) => {
      const funcs = b.funcionalidades.filter((f) => f.tipo === "enum");
      if (!funcs.length) return "";
      const leyenda = funcs
        .map((f) => `<span class="code">${f.id}</span> ${esc(f.nombre)}`)
        .join(" · ");
      const fila = (nombre, celdas, clase = "") =>
        `<tr class="${clase}"><th scope="row">${esc(nombre)}</th>${funcs
          .map((f) => {
            const cell = celdas[f.id];
            const v = cell.valor;
            return `<td class="glifo" title="${esc(cell.evidencia ?? cell.nota ?? "")}">${GLIFO[v] ?? "?"}<span class="sr">${VALOR_LABEL[v] ?? v}</span></td>`;
          })
          .join("")}</tr>`;
      return `
      <div class="bloque">
      <h3>Bloque ${b.id} · ${BLOQUES[b.id] ?? ""}</h3>
      <p class="tiny muted legend-row">${leyenda}</p>
      <table class="data matrix">
        <caption>Bloque ${b.id}: ${BLOQUES[b.id] ?? ""}</caption>
        <thead><tr><th scope="col" class="w-prov">Proveedor</th>${funcs
          .map((f) => `<th scope="col" class="glifo">${f.id}</th>`)
          .join("")}</tr></thead>
        <tbody>
          ${fila("MESAPAY", ESTUDIO.mesapay.funcionalidades, "mesapay")}
          ${lista.map((c) => fila(c.nombre, c.funcionalidades)).join("")}
        </tbody>
      </table>
      </div>`;
    })
    .join("");

  return `
<section class="page">
  <h2>${titulo}</h2>
  ${subtitulo ? `<p>${subtitulo}</p>` : ""}
  <table class="data compact legend">
    <caption>Cómo leer la matriz</caption>
    <thead><tr><th scope="col">Símbolo</th><th scope="col">Valor</th><th scope="col">Qué significa</th></tr></thead>
    <tbody>
      <tr><td class="glifo">${GLIFO.si}</td><th scope="row">Sí</th><td>La fuente del proveedor lo afirma.</td></tr>
      <tr><td class="glifo">${GLIFO.parcial}</td><th scope="row">Parcial</th><td>Lo hace con un alcance menor que el de la funcionalidad descrita.</td></tr>
      <tr><td class="glifo">${GLIFO.no}</td><th scope="row">No</th><td>Hay una fuente que dice que no lo hace.</td></tr>
      <tr><td class="glifo">${GLIFO.no_verificado}</td><th scope="row">No verificado</th><td>Ninguna fuente pública lo afirma ni lo niega.</td></tr>
    </tbody>
  </table>
  ${tablas}
</section>`;
}

function textoLibre(lista) {
  const secciones = textoFuncs
    .map(
      (f) => `
      <h3>${f.id} · ${esc(f.nombre)}</h3>
      <table class="data compact">
        <caption>${esc(f.nombre)} por proveedor</caption>
        <thead><tr><th scope="col" class="w-prov">Proveedor</th><th scope="col">Lo que publica</th></tr></thead>
        <tbody>
          <tr class="mesapay"><th scope="row">MESAPAY</th><td class="detail">${esc(ESTUDIO.mesapay.funcionalidades[f.id].nota)}</td></tr>
          ${lista
            .map(
              (c) =>
                `<tr><th scope="row">${esc(c.nombre)}</th><td class="detail">${esc(c.funcionalidades[f.id].valor)}</td></tr>`,
            )
            .join("")}
        </tbody>
      </table>`,
    )
    .join("");
  return `
<section class="page">
  <h2>Soporte, hardware, implementación y contrato</h2>
  <p>Estas cuatro filas de la taxonomía no son un sí o un no: cada proveedor publica sus propias
    condiciones y acá se recogen tal como se leyeron en la fuente.</p>
  ${secciones}
</section>`;
}

function metodologia() {
  return `
<section class="page">
  <h2>Metodología</h2>

  <h3>Reglas de evidencia</h3>
  <ol>
    <li>Cada dato sale de la página oficial del proveedor: precios, producto o documentación. Las
      referencias de prensa o de comparadores quedan marcadas como fuente secundaria.</li>
    <li>Toda cifra publicada lleva su enlace y la fecha en que se consultó.</li>
    <li>Una funcionalidad es «no» sólo cuando hay una fuente que lo dice. Si no hay evidencia, es
      «no verificado».</li>
    <li>No se llenaron formularios, no se pidieron demos ni cotizaciones, y no se compartió
      información de MESAPAY con ningún proveedor.</li>
    <li>Cuando falta un componente obligatorio del perfil, el costo no se estima: queda sin total
      cerrado, con el motivo y el piso verificable.</li>
  </ol>

  <h3>Los tres perfiles</h3>
  <p>Son supuestos del estudio, no datos de un restaurante real, y se aplican igual a todos los
    proveedores.</p>
  <table class="data compact">
    <caption>Supuestos de cada perfil</caption>
    <thead><tr>
      <th scope="col">Perfil</th><th scope="col" class="w-num">Sedes</th><th scope="col" class="w-num">Mesas</th>
      <th scope="col" class="w-num">Cajas</th><th scope="col" class="w-num">Usuarios</th>
      <th scope="col" class="w-num">KDS</th><th scope="col" class="w-num">Ventas al mes</th>
      <th scope="col" class="w-num">Transacciones</th><th scope="col" class="w-num">Digital</th>
    </tr></thead>
    <tbody>${ESTUDIO.perfiles
      .map(
        (p) => `<tr>
        <th scope="row">${p.id} · ${PERFIL_NOMBRE[p.id] ?? ""}</th>
        <td class="num">${nf(p.sedes)}</td><td class="num">${nf(p.mesas)}</td>
        <td class="num">${nf(p.cajas)}</td><td class="num">${nf(p.usuarios)}</td>
        <td class="num">${nf(p.kds)}</td><td class="num">${cop(p.ventasMesCop)}</td>
        <td class="num">${nf(p.transaccionesMes)}</td><td class="num">${nf(p.porcentajeDigital)} %</td>
      </tr>`,
      )
      .join("")}</tbody>
  </table>

  <h3>Qué entra en el costo y qué no</h3>
  <p><strong>Entra:</strong> la suscripción del plan que cubre el perfil, los documentos electrónicos
    cuando se cobran aparte o por documento, los cobros variables sobre las ventas, y el hardware
    amortizado a 24 meses cuando el proveedor lo exige.</p>
  <p><strong>No entra:</strong> el internet y los equipos que el restaurante ya tiene, la impresora
    térmica, los servicios de implementación opcionales, los módulos que el perfil no necesita, ni
    los honorarios del contador.</p>
  <p>El IVA se reporta tal como lo declara cada proveedor. Varias tarjetas de precio no dicen si el
    monto lo incluye; en esos casos la tabla lo dice así y no se agrega ni se descuenta nada.</p>

  <h3>Tasas de conversión</h3>
  <p>Las tarifas en otra moneda se dejan en su moneda original y la conversión va aparte, con estas
    tasas del ${fechaLarga(ESTUDIO.fechaCorte)}.</p>
  <table class="data compact">
    <caption>Tasas de conversión usadas</caption>
    <thead><tr><th scope="col">Moneda</th><th scope="col" class="w-num">Pesos colombianos</th><th scope="col">Fuente</th></tr></thead>
    <tbody>${ESTUDIO.tasas
      .map(
        (t) =>
          `<tr><th scope="row">${RATE_LABEL[t.clave] ?? t.clave}</th><td class="num">${nf(t.valor, 2)}</td><td class="url">${esc(t.url ?? "")}</td></tr>`,
      )
      .join("")}</tbody>
  </table>

  <h3>Límites de este estudio</h3>
  <ul>
    <li>Es una foto del ${fechaLarga(ESTUDIO.fechaCorte)}. Los precios y los planes cambian.</li>
    <li>Mide lo que cada proveedor publica, no lo que entrega en una instalación real.</li>
    <li>Los proveedores que no publican tarifas para Colombia quedan sin costo en las tablas; no se
      les asignó una cifra de otro país.</li>
    <li>No incluye reseñas, calificaciones ni opiniones de usuarios.</li>
    <li>Las funcionalidades de MESAPAY salen de una revisión de su propio producto, no de una
      auditoría externa.</li>
  </ul>

  <h3>Lo que falta verificar</h3>
  <p>Estos temas están abiertos y no se publican hasta tener fuente:</p>
  <ul>${ESTUDIO.pendientes
    .map((id) => `<li>${esc(PENDIENTE_TEXTO[id] ?? id)}</li>`)
    .join("")}</ul>

  ${
    ESTUDIO.descartados.length
      ? `<h3>Proveedores revisados y descartados</h3>
  <table class="data compact">
    <caption>Proveedores que se revisaron y quedaron fuera</caption>
    <thead><tr><th scope="col" class="w-prov">Proveedor</th><th scope="col">Motivo</th></tr></thead>
    <tbody>${ESTUDIO.descartados
      .map((d) => `<tr><th scope="row">${esc(d.nombre)}</th><td class="detail">${esc(d.motivo)}</td></tr>`)
      .join("")}</tbody>
  </table>`
      : ""
  }

  <h3>Corrección de datos</h3>
  <p>Si ve un dato desactualizado, escríbanos a info@mesapay.co y lo corregimos en la siguiente
    versión. La versión en línea de este estudio está en mesapay.co/comparativa.</p>
</section>`;
}

function anexoReferencia() {
  if (!referencia.length) return "";
  const fichas = referencia
    .map(
      (c) => `
      <h3>${esc(c.nombre)}</h3>
      <table class="data compact">
        <caption>Ficha de ${esc(c.nombre)}</caption>
        <tbody>
          <tr><th scope="row">País de origen</th><td>${esc(c.paisOrigen)}</td></tr>
          <tr><th scope="row">Opera en Colombia</th><td>${VALOR_LABEL[c.operaColombia] ?? esc(c.operaColombia)}</td></tr>
          <tr><th scope="row">Opera en México</th><td>${VALOR_LABEL[c.operaMexico] ?? esc(c.operaMexico)}</td></tr>
          <tr><th scope="row">Mensaje de portada</th><td class="detail">${esc(c.mensajePrincipal)}</td></tr>
          ${c.planes
            .map(
              (p) => `<tr><th scope="row">${esc(p.plan)}</th><td class="detail">${
                typeof (p.precioCopEquiv ?? p.precio) === "number" && (p.precioCopEquiv ?? p.precio) > 0
                  ? `${esc(p.precio ?? "")} ${esc(p.moneda)} · equivalente ${cop(p.precioCopEquiv)} al mes`
                  : "No publica la tarifa"
              }${p.incluye ? `<br><span class="tiny muted">Incluye: ${esc(p.incluye)}</span>` : ""}${
                p.limites ? `<br><span class="tiny muted">Límites: ${esc(p.limites)}</span>` : ""
              }<br><span class="tiny muted">Fuente consultada el ${fechaLarga(p.fecha)}</span></td></tr>`,
            )
            .join("")}
          ${perfiles
            .map(
              (perfil) =>
                `<tr><th scope="row">Costo en ${perfil}</th><td class="detail">${montoCelda(c.costos[perfil])}<br><span class="tiny muted">${esc(c.costos[perfil].desglose)}</span></td></tr>`,
            )
            .join("")}
        </tbody>
      </table>`,
    )
    .join("");

  return `
<section class="page">
  <h2>Anexo A · Proveedores internacionales de referencia</h2>
  <p>Estos proveedores no operan en Colombia o no publican tarifas para el país, así que no entran
    en las comparaciones de costo de las secciones anteriores ni en la versión en línea del estudio.
    Se incluyen acá como referencia de mercado.</p>
  ${fichas}
  ${matriz(referencia, "Matriz de los proveedores de referencia", "")}
</section>`;
}

function anexoFuentes() {
  return `
<section class="page">
  <h2>Anexo B · Fuentes</h2>
  <p>${ESTUDIO.fuentes.length} páginas, todas consultadas el ${fechaLarga(ESTUDIO.fechaCorte)} o
    antes. La fecha de cada una es la de su última consulta.</p>
  <table class="data compact">
    <caption>Fuentes del estudio con su fecha de consulta</caption>
    <thead><tr><th scope="col">Fuente</th><th scope="col" class="w-num">Consultada</th><th scope="col" class="w-num">Datos</th></tr></thead>
    <tbody>${ESTUDIO.fuentes
      .map(
        (f) =>
          `<tr><th scope="row" class="url">${esc(f.url)}</th><td class="num">${fechaLarga(f.fecha)}</td><td class="num">${nf(f.usos)}</td></tr>`,
      )
      .join("")}</tbody>
  </table>
</section>`;
}

/* -------------------------------- HTML -------------------------------- */

const CSS = `
:root {
  --bone: #F5F1EA; --paper: #FBF8F3; --cream: #EFE8DC; --ink: #1A1613; --ink-3: #423B35;
  --muted: #6B6259; --hairline: #D8CFBF; --terracotta: #A8401F;
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  font-family: Georgia, 'Times New Roman', serif;
  font-size: 9.2pt; line-height: 1.45; color: var(--ink); background: #fff;
  -webkit-print-color-adjust: exact; print-color-adjust: exact;
}
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
h1, h2, h3 { font-weight: normal; letter-spacing: -0.01em; }
h1 { font-size: 30pt; line-height: 1.08; margin: 0 0 14pt; }
h2 {
  font-size: 16pt; margin: 0 0 8pt; padding-bottom: 4pt;
  border-bottom: 1.2pt solid var(--ink); break-after: avoid;
}
h3 {
  font-size: 11pt; margin: 14pt 0 4pt; color: var(--terracotta);
  break-after: avoid; break-inside: avoid;
}
p, ul, ol { margin: 0 0 7pt; }
ul, ol { padding-left: 14pt; }
li { margin-bottom: 3pt; }
.tiny { font-size: 7.6pt; line-height: 1.35; }
.muted { color: var(--muted); }
.code {
  font-family: 'SF Mono', Menlo, monospace; font-size: 7.4pt;
  letter-spacing: 0.06em; color: var(--muted);
}
.url { font-family: 'SF Mono', Menlo, monospace; font-size: 7.2pt; word-break: break-all; font-weight: normal; }

/* Portada */
.cover { height: 247mm; display: flex; flex-direction: column; justify-content: space-between; }
.cover-top { display: flex; flex-direction: column; gap: 12pt; align-items: flex-start; }
.wordmark {
  font-family: 'SF Mono', Menlo, monospace; font-size: 13pt; letter-spacing: 0.26em;
  margin: 0; padding-bottom: 8pt; border-bottom: 1.4pt solid var(--ink); width: 100%;
}
.cover-bottom { max-width: 150mm; }
.cover-kicker {
  font-family: 'SF Mono', Menlo, monospace; font-size: 8pt; text-transform: uppercase;
  letter-spacing: 0.22em; color: var(--terracotta); margin-bottom: 10pt;
}
.cover-sub { font-size: 11pt; line-height: 1.5; color: var(--ink-3); margin-bottom: 16pt; }
.cover-meta {
  display: grid; grid-template-columns: 38mm 1fr; gap: 3pt 8pt;
  border-top: 1.2pt solid var(--ink); padding-top: 10pt; margin: 0 0 14pt; font-size: 9pt;
}
.cover-meta dt { color: var(--muted); }
.cover-meta dd { margin: 0; }
.cover-note { font-size: 7.6pt; color: var(--muted); border-top: 0.6pt solid var(--hairline); padding-top: 8pt; }
.draft-cover {
  border: 1.4pt solid var(--terracotta); color: var(--terracotta); padding: 6pt 10pt;
  font-family: 'SF Mono', Menlo, monospace; font-size: 10pt; letter-spacing: 0.14em;
  text-transform: uppercase; margin: 0;
}

/* Secciones: cada una empieza en página nueva */
.page { break-before: page; }
.page.first { break-before: auto; }

/* Tablas */
table.data { width: 100%; border-collapse: collapse; margin: 6pt 0 10pt; font-size: 8.2pt; }
table.data caption { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
table.data thead { display: table-header-group; }
table.data tfoot { display: table-footer-group; }
table.data tr { break-inside: avoid; page-break-inside: avoid; }
table.data th, table.data td {
  border-bottom: 0.6pt solid var(--hairline); padding: 3.4pt 4pt; text-align: left; vertical-align: top;
}
table.data thead th {
  border-bottom: 1pt solid var(--ink); background: var(--cream); font-size: 7.4pt;
  text-transform: uppercase; letter-spacing: 0.07em; color: var(--ink-3); font-weight: normal;
}
table.data tbody th { font-weight: bold; }
table.data .num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
table.data .detail { font-size: 7.8pt; line-height: 1.38; color: var(--ink-3); }
table.data.compact th, table.data.compact td { padding: 2.6pt 4pt; }
table.data .w-prov { width: 48mm; }
table.data .w-num { width: 22mm; }
tr.mesapay > th, tr.mesapay > td { background: var(--cream); }
tr.mesapay > th:first-child { border-left: 1.4pt solid var(--terracotta); }

/* Matriz */
/* Cada bloque (título + leyenda + tabla) intenta no partirse entre páginas. */
.bloque { break-inside: avoid; page-break-inside: avoid; }
table.matrix { font-size: 8pt; }
table.matrix .glifo { text-align: center; width: 9mm; padding-left: 1pt; padding-right: 1pt; }
table.matrix tbody td.glifo { font-size: 10pt; line-height: 1; }
table.legend .glifo { text-align: center; width: 12mm; font-size: 11pt; }
.legend-row { margin-bottom: 2pt; }
`;

const HEADER = (titulo) => `
<div style="font-family: Georgia, serif; font-size: 7pt; color: #6B6259; width: 100%;
  padding: 0 14mm; display: flex; justify-content: space-between; border-bottom: 0.5pt solid #D8CFBF;
  padding-bottom: 3pt;">
  <span>${titulo}</span>
  <span>Corte ${fechaLarga(ESTUDIO.fechaCorte)}</span>
</div>`;

const FOOTER = `
<div style="font-family: Georgia, serif; font-size: 7pt; color: #6B6259; width: 100%;
  padding: 0 14mm; display: flex; justify-content: space-between; border-top: 0.5pt solid #D8CFBF;
  padding-top: 3pt;">
  <span>MESAPAY · mesapay.co/comparativa${BORRADOR ? ` · ${MARCA_BORRADOR}` : ""}</span>
  <span>Página <span class="pageNumber"></span> de <span class="totalPages"></span></span>
</div>`;

function documento(cuerpo) {
  return `<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <title>MESAPAY · Estudio de costos y funcionalidades de la competencia</title>
  <style>${CSS}</style>
</head>
<body>
${cuerpo}
</body>
</html>`;
}

/** La portada se imprime aparte: sin encabezado corrido y sin numeración. */
function htmlPortada() {
  return documento(portada());
}

/**
 * El cuerpo lleva el encabezado repetido y la numeración. La primera sección
 * no fuerza salto de página (`first`) para no dejar una página en blanco.
 */
function htmlCuerpo() {
  const secciones = [
    resumenEjecutivo(),
    ...perfiles.map((p) => tablaCostos(p)),
    tablaComisiones(),
    matriz(
      web,
      `Matriz de funcionalidades · ${web.length} proveedores que operan en Colombia`,
      `${enumIds.length} funcionalidades con valor sí, parcial, no o no verificado, más las cuatro de texto libre que van en la sección siguiente. MESAPAY es una fila más.`,
    ),
    textoLibre(web),
    metodologia(),
    anexoReferencia(),
    anexoFuentes(),
  ].filter(Boolean);
  return documento(secciones.join("\n").replace('<section class="page">', '<section class="page first">'));
}

/* --------------------------------- CLI --------------------------------- */

async function main() {
  writeFileSync(HTML_PORTADA, htmlPortada());
  writeFileSync(HTML_CUERPO, htmlCuerpo());
  if (htmlOnly) {
    console.log(`✓ HTML de impresión en ${HTML_PORTADA} y ${HTML_CUERPO} (no se generó el PDF)`);
    return;
  }

  const { chromium } = await import("playwright");
  const { PDFDocument } = await import("pdf-lib");
  const browser = await chromium.launch();
  let portadaPdf;
  let cuerpoPdf;
  try {
    const page = await browser.newPage();
    const comun = {
      format: "A4",
      printBackground: true,
      margin: { top: "18mm", bottom: "16mm", left: "14mm", right: "14mm" },
    };
    await page.goto(`file://${HTML_PORTADA}`, { waitUntil: "load" });
    portadaPdf = await page.pdf({ ...comun, displayHeaderFooter: false });
    await page.goto(`file://${HTML_CUERPO}`, { waitUntil: "load" });
    cuerpoPdf = await page.pdf({
      ...comun,
      displayHeaderFooter: true,
      headerTemplate: HEADER("Estudio de costos y funcionalidades de la competencia"),
      footerTemplate: FOOTER,
    });
  } finally {
    await browser.close();
    rmSync(HTML_PORTADA, { force: true });
    rmSync(HTML_CUERPO, { force: true });
  }

  // Se unen para que la portada no lleve el encabezado corrido ni número.
  const doc = await PDFDocument.create();
  doc.setTitle("MESAPAY · Estudio de costos y funcionalidades de la competencia");
  doc.setAuthor("MESAPAY");
  doc.setSubject(
    `Costos y funcionalidades de la competencia · corte ${ESTUDIO.fechaCorte}` +
      (BORRADOR ? ` · ${MARCA_BORRADOR}` : ""),
  );
  doc.setCreationDate(new Date(`${ESTUDIO.fechaCorte}T12:00:00Z`));
  doc.setModificationDate(new Date(`${ESTUDIO.fechaCorte}T12:00:00Z`));
  for (const fuente of [portadaPdf, cuerpoPdf]) {
    const src = await PDFDocument.load(fuente);
    const paginas = await doc.copyPages(src, src.getPageIndices());
    paginas.forEach((pg) => doc.addPage(pg));
  }
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, await doc.save());

  console.log(
    `✓ ${OUT}\n  ${doc.getPageCount()} páginas · ${web.length} proveedores en Colombia + ` +
      `${referencia.length} de referencia (anexo A), ${ESTUDIO.fuentes.length} fuentes (anexo B).\n  ` +
      (BORRADOR
        ? `Marcado «${MARCA_BORRADOR}» porque estudio.json tiene verificado: false.`
        : "Sin marca de borrador: estudio.json está verificado."),
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
