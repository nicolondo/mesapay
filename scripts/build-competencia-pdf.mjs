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
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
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
const RUTA_PDF = "public/comparativa/MESAPAY-estudio-competencia-2026-12.pdf";
const RUTA_MANIFIESTO = "src/content/competencia/artefactos.json";
const PUBLICADO = resolve(join(ROOT, RUTA_PDF));
const OUT = resolve(outArg >= 0 && args[outArg + 1] ? args[outArg + 1] : PUBLICADO);
/* Dos copias del documento pueden generarse a la vez —la comprobación de
   artefactos regenera mientras alguien edita— así que los temporales llevan
   el pid y un sufijo propio. Con `--html-only` quedan a la vista en la raíz. */
const marca = htmlOnly ? "" : `.${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const dirTemporal = htmlOnly ? ROOT : tmpdir();
const HTML_PORTADA = join(dirTemporal, `.competencia-portada${marca}.html`);
const HTML_CUERPO = join(dirTemporal, `.competencia-cuerpo${marca}.html`);

const BORRADOR = !ESTUDIO.verificado;
const MARCA_BORRADOR = "BORRADOR — datos en verificación";

/* ----------------------------- formateo ----------------------------- */

// Misma convención que src/lib/format.ts: miles «,» y decimales «.».
const grupos = new Intl.NumberFormat("en-US");
const cop = (pesos) => (typeof pesos === "number" ? `$${grupos.format(Math.round(pesos))}` : "—");
const nf = (n, dec = 0) =>
  new Intl.NumberFormat("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec }).format(n);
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
/**
 * Mientras `mesapay.precios` sea nulo, el estudio dice lo que hay —no hay
 * tarifa en el documento— sin describir una modalidad comercial que ningún
 * dato aprobado sostiene y sin hablar de decisiones internas.
 */
const TARIFA_MESAPAY = ESTUDIO.mesapay.precios
  ? "La tarifa de suscripción de MESAPAY figura en la sección de precios publicados."
  : "A la fecha de corte, el estudio no incluye una tarifa de suscripción de MESAPAY.";
/** Conceptos que la declaración de MESAPAY no especifica, en su orden. */
const PENDIENTE_LABEL = {
  iva: "el IVA",
  fijo: "el cargo fijo por transacción",
  otrasFranquicias: "las demás franquicias",
  creditoDebito: "la distinción entre crédito y débito",
  plazoAbono: "el plazo de abono",
};
/** «a, b, c ni d»: una enumeración de lo que falta, no una lista de tareas. */
const enumerarNi = (xs) =>
  xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} ni ${xs[xs.length - 1]}`;

const PENDIENTE_TEXTO = {
  efecto_retenciones_sobre_pagos:
    "El tratamiento tributario de cada tarifa y de cada medio de pago, que depende del régimen de cada restaurante y de su municipio.",
  cotizaciones_no_publicadas:
    "Las tarifas de los proveedores que sólo cotizan por demo, que este estudio no solicitó.",
  tramos_documentos_electronicos:
    "Los tramos exactos de los complementos de documentos electrónicos que se publican como «desde» un valor.",
  iva_final_en_checkout:
    "Si el monto final en el checkout de cada proveedor incluye impuestos, cuando su tarjeta de precio no lo dice.",
};

const porNombre = (a, b) => a.nombre.localeCompare(b.nombre, "es");
const web = ESTUDIO.competidores.filter((c) => c.enWeb).sort(porNombre);
const referencia = ESTUDIO.competidores.filter((c) => !c.enWeb).sort(porNombre);
const perfiles = ESTUDIO.perfiles.map((p) => p.id);
const enumIds = ESTUDIO.bloques.flatMap((b) =>
  b.funcionalidades.filter((f) => f.tipo === "enum").map((f) => f.id),
);
const textoFuncs = ESTUDIO.bloques.flatMap((b) => b.funcionalidades.filter((f) => f.tipo === "texto"));

const ESTADO_LABEL = {
  ejemplo_confirmado: "Ejemplo confirmado",
  ejemplo_condicional: "Ejemplo condicional",
};
/** Una fórmula de un número suelto no añade nada al monto que ya se ve. */
const esCuenta = (f) => /[+×*/()−-]/.test(f ?? "");
const dominio = (url) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url ?? "";
  }
};
const REFS = new Map(ESTUDIO.fuentes.map((f) => [f.url, f.ref]));
/**
 * Referencia numerada a una fuente del anexo C. Se imprime «[12]» y el
 * número es a la vez un enlace real: así el PDF se puede comprobar en papel
 * (buscando el 12 en el anexo) y en pantalla (pulsando el enlace).
 */
const ref = (url) => {
  const n = REFS.get(url);
  if (!n) return "";
  return `<a class="ref" href="#fuente-${n}">[${n}]</a>`;
};
const fuenteLinea = (url, fecha, extra) => {
  if (!url || !fecha) return "";
  const base = `Fuente: <a href="${esc(url)}">${esc(dominio(url))}</a>, consultado el ${fechaLarga(
    fecha,
  )} ${ref(url)}`;
  const otras = (Array.isArray(extra) ? extra : [extra])
    .filter(Boolean)
    .map((u) => ` · <a href="${esc(u)}">${esc(dominio(u))}</a> ${ref(u)}`)
    .join("");
  return base + otras;
};
/**
 * Todas las fuentes de un dato, sin repetir: la principal, la adicional y
 * las que `fuentesPorCampo` asocia a un campo concreto. Perder una es
 * perder la condición que sostiene el dato —el cupo de terminales de
 * Alegra vive en su manual, no en el tarifario—, así que se imprimen todas.
 */
const otrasFuentes = (x, omitir = []) => {
  const vistas = new Set([x?.url]);
  const fuera = [];
  const candidatas = [
    x?.urlAdicional,
    ...Object.entries(x?.fuentesPorCampo ?? {})
      .filter(([campo]) => !omitir.includes(campo))
      .map(([, u]) => u),
  ];
  for (const u of candidatas) {
    if (!u || vistas.has(u)) continue;
    vistas.add(u);
    fuera.push(u);
  }
  return fuera;
};
const ejemplos = (perfil, capa) =>
  web
    .map((c) => ({ c, x: c.costos[perfil] }))
    .filter((e) => e.x?.esEjemplo && e.x.capa === capa)
    .sort((a, b) => porNombre(a.c, b.c));
const sinCifra = (perfil) =>
  web
    .map((c) => ({ c, x: c.costos[perfil] }))
    .filter((e) => e.x && !e.x.esEjemplo)
    .sort((a, b) => porNombre(a.c, b.c));
/** Importe con su moneda; la UF chilena no es ISO 4217 y rompería Intl. */
const importe = (valor, moneda) => {
  if (typeof valor !== "number") return "—";
  const code = (moneda || "COP").trim().toUpperCase();
  return code === "COP" ? `${cop(valor)} COP` : `${grupos.format(valor)} ${code}`;
};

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
    <p class="cover-sub">Software para restaurantes que opera en Colombia: precios publicados,
      comisiones de pago y ${enumIds.length + textoFuncs.length} funcionalidades, con la fuente y la
      fecha de consulta de cada dato.</p>
    <dl class="cover-meta">
      <dt>Fecha de corte</dt><dd>${fechaLarga(ESTUDIO.fechaCorte)}</dd>
      <dt>Alcance</dt><dd>${web.length} proveedores que operan en Colombia y ${referencia.length} proveedores sin oferta colombiana acreditada en este estudio (anexo A)</dd>
      <dt>Fuentes</dt><dd>${ESTUDIO.fuentes.length} fuentes públicas y la declaración de MESAPAY, identificadas en cada sección (anexo C)</dd>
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
  const celdas = resumen.celdasWeb;
  const acreditadas = celdas.total - celdas.no_verificado;
  const filas = perfiles
    .map((p) => {
      const r = resumen.costosPorPerfil[p];
      return `<tr>
        <th scope="row">${esc(p)} · ${PERFIL_NOMBRE[p] ?? ""}</th>
        <td class="num">${nf(r.ejemplos)}</td>
        <td class="num">${nf(r.noCalculables)}</td>
      </tr>`;
    })
    .join("");

  return `
<section class="page">
  <h2>Resumen</h2>
  <p>Este documento recoge, con fuentes públicas del ${fechaLarga(ESTUDIO.fechaCorte)}, lo que
    ${web.length} proveedores que operan en Colombia publican sobre sus precios, sus comisiones de
    pago y sus funcionalidades. Todo dato publicado lleva enlace y fecha de consulta; lo que no
    está publicado se declara como tal y no se estima.</p>

  <h3>Qué contiene y qué no</h3>
  <ul>
    <li><strong>Precios publicados.</strong> El plan, el importe, la moneda, la periodicidad y las
      condiciones tal como aparecen en la página del proveedor. No se ordenan por precio: dos
      planes no son comparables hasta leer sus límites.</li>
    <li><strong>Ejemplos de costo recurrente.</strong> No son precios ni cotizaciones: son cuentas
      hechas con tarifas publicadas y con los supuestos escritos junto a cada monto. El software y
      el procesamiento de pagos son capas distintas y no se suman.</li>
    <li><strong>Comisiones de pago.</strong> Se transcriben tal como las publica cada proveedor,
      sin añadirles ningún impuesto. Las observaciones del reporte regulatorio se presentan por
      entidad, sin promediarlas entre sí.</li>
    <li><strong>Funcionalidades.</strong> ${nf(acreditadas)} de ${nf(celdas.total)} celdas quedaron
      sostenidas por una fuente pública; las demás figuran como «no verificado», que no es un «no».</li>
    <li>No contiene conclusiones del estudio sobre un competidor que una página suya no sostenga,
      ni reseñas, calificaciones u opiniones de usuarios.</li>
  </ul>

  <h3>Ejemplos de costo por perfil</h3>
  <table class="data">
    <caption>Ejemplos publicables y filas sin cifra, por perfil</caption>
    <thead><tr>
      <th scope="col">Perfil</th>
      <th scope="col">Ejemplos publicables</th>
      <th scope="col">Sin cifra publicable</th>
    </tr></thead>
    <tbody>${filas}</tbody>
  </table>
  <p class="tiny muted">Un proveedor queda sin cifra cuando no publica todo lo que ese perfil
    necesita. No se le asigna un valor estimado.</p>

  <h3>MESAPAY en el mismo cuadro</h3>
  <p>MESAPAY aparece como una fila más de la matriz, con sus ausencias a la vista:
    ${resumen.mesapay.si} funcionalidades en «sí», ${resumen.mesapay.parcial} en «parcial» y
    ${resumen.mesapay.no} en «no» de ${resumen.mesapay.total}. Esa fila sale de revisar su propio
    producto, mientras que las de los demás salen sólo de lo que publican: es una diferencia de
    documentación disponible, no de producto.</p>
  <p>${TARIFA_MESAPAY} ${
    ESTUDIO.mesapay.comisionPagos
      ? `La única cifra propia del estudio es su comisión de pagos declarada, ${nf(
          ESTUDIO.mesapay.comisionPagos.tasa,
          1,
        )} % en ${esc(ESTUDIO.mesapay.comisionPagos.franquicias)} cobrando con ${esc(
          ESTUDIO.mesapay.comisionPagos.canal,
        )}; se detalla en «Comisiones de pago».`
      : "El estudio tampoco incluye una comisión de pagos de MESAPAY."
  }</p>
</section>`;
}

function hallazgos() {
  if (!ESTUDIO.afirmaciones.length) return "";
  return `
<section class="page">
  <h2>Lo que dicen las fuentes</h2>
  <p>Cada punto es una afirmación con su fuente y con la condición bajo la cual es cierta. El
    estudio no publica ninguna conclusión sobre un proveedor que una página suya no sostenga.</p>
  <dl class="hallazgos">
    ${ESTUDIO.afirmaciones
      .map(
        (a) => `<div>
      <dt>${esc(a.texto)}</dt>
      <dd>${a.condicion ? `${esc(a.condicion)} ` : ""}<span class="tiny muted">${fuenteLinea(
        a.url,
        a.fecha,
        a.urlAdicional,
      )}</span></dd>
    </div>`,
      )
      .join("")}
  </dl>
</section>`;
}

function tablaPrecios() {
  const fichas = web
    .map((c) => ({ c, planes: c.planes.filter((p) => p.enWeb) }))
    .filter(({ planes }) => planes.length)
    .map(({ c, planes }) => {
      const filas = planes
        .map((p) => {
          const detalle = [
            ["Incluye", p.incluye],
            ["Límites", p.limites],
            ["Se cobra aparte", p.costosAparte],
            // El descuento cambia lo que se paga tanto como la periodicidad,
            // y su condición («no indica que se acumulen») viaja con él.
            ["Descuento anunciado", p.descuentoAnual],
            ["Permanencia y prueba", p.permanenciaPrueba],
          ]
            .filter(([, v]) => v)
            .map(([k, v]) => `<strong>${k}:</strong> ${esc(v)}`)
            .join("<br>");
          const precio =
            p.precio === null
              ? `<span class="muted">${esc(p.precioTexto || "No publica la tarifa")}</span>`
              : `<strong>${p.tipoPrecio === "desde" ? "desde " : ""}${esc(importe(p.precio, p.moneda))}</strong>` +
                (p.periodo ? `<br><span class="tiny muted">${esc(p.periodo)}</span>` : "") +
                (p.moneda !== "COP" && typeof p.precioCopEquiv === "number"
                  ? `<br><span class="tiny muted">${cop(p.precioCopEquiv)} COP</span>`
                  : "");
          return `<tr>
            <th scope="row">${esc(p.plan)}${p.unidad ? `<br><span class="tiny muted">por ${esc(p.unidad)}</span>` : ""}</th>
            <td class="num">${precio}</td>
            <td class="detail">${detalle}${
              p.notaVerificacion ? `${detalle ? "<br>" : ""}<strong>Condición:</strong> ${esc(p.notaVerificacion)}` : ""
            }${
              p.ivaIncluido ? `<br><strong>IVA:</strong> ${esc(p.ivaIncluido)}` : ""
            }${
              p.citaTextual && p.precio !== null ? `<br><em>«${esc(p.citaTextual)}»</em>` : ""
            }<br><span class="tiny muted">${fuenteLinea(
              p.url,
              p.fecha,
              otrasFuentes(p),
            )}</span></td>
          </tr>`;
        })
        .join("");
      return `
      <h3>${esc(c.nombre)}</h3>
      <table class="data compact">
        <caption>Planes publicados por ${esc(c.nombre)}</caption>
        <thead><tr>
          <th scope="col" class="w-prov">Plan</th>
          <th scope="col" class="w-num">Precio publicado</th>
          <th scope="col">Qué incluye, límites y condiciones</th>
        </tr></thead>
        <tbody>${filas}</tbody>
      </table>`;
    })
    .join("");

  return `
<section class="page">
  <h2>Precios publicados</h2>
  <p>El plan, el precio, la periodicidad, qué incluye, qué límites tiene y qué se cobra aparte, tal
    como aparece en la página de cada proveedor. No están ordenados por precio.</p>
  <p class="tiny muted">${TARIFA_MESAPAY} Su comisión de pagos declarada está en «Comisiones de
    pago», y sus funcionalidades en la matriz.</p>
  <p class="tiny muted">Las tarifas publicadas pueden no incluir impuestos ni retenciones;
    consúltalo con tu contador.</p>
  ${fichas}
</section>`;
}

function tablaEjemplos(perfil) {
  const p = ESTUDIO.perfiles.find((x) => x.id === perfil);
  const capa = (clave, titulo) => {
    const filas = ejemplos(perfil, clave);
    if (!filas.length) {
      return `<h3>${titulo}</h3><p>En este perfil no hay ningún ejemplo que se sostenga con la
        información publicada.</p>`;
    }
    return `
      <h3>${titulo}</h3>
      <table class="data">
        <caption>Ejemplos de costo recurrente de ${titulo.toLowerCase()} en el perfil ${esc(perfil)}</caption>
        <thead><tr>
          <th scope="col" class="w-prov">Proveedor y plan considerado</th>
          <th scope="col" class="w-num">Al mes</th>
          <th scope="col">Condiciones del ejemplo</th>
        </tr></thead>
        <tbody>${filas
          .map(
            ({ c, x }) => `<tr>
          <th scope="row">${esc(c.nombre)}<br><span class="tiny muted">${esc(x.plan)}</span>
            <br><span class="tiny">${ESTADO_LABEL[x.estado] ?? ""}</span></th>
          <td class="num"><strong>${cop(x.monto)} COP</strong>${
            esCuenta(x.formulaLegible)
              ? `<br><span class="tiny muted">${esc(x.formulaLegible)}</span>`
              : ""
          }</td>
          <td class="detail">${esc(x.condiciones)}${
            x.alternativa
              ? `<br><br><strong>Variante del mismo ejemplo:</strong> ${cop(
                  x.alternativa.monto,
                )} COP. ${esc(x.alternativa.condiciones)}${
                  esCuenta(x.alternativa.formulaLegible)
                    ? ` <span class="tiny muted">${esc(x.alternativa.formulaLegible)}</span>`
                    : ""
                }`
              : ""
          }<br><span class="tiny muted">${fuenteLinea(x.url, x.fecha, otrasFuentes(x))}</span></td>
        </tr>`,
          )
          .join("")}</tbody>
      </table>`;
  };

  const faltan = sinCifra(perfil);
  return `
<section class="page">
  <h2>Ejemplos de costo recurrente — perfil ${esc(perfil)}, ${PERFIL_NOMBRE[perfil] ?? ""}</h2>
  <p class="tiny muted">${p.sedes} sede(s), ${p.mesas} mesas, ${p.cajas} cajas, ${p.usuarios} usuarios,
    ${p.kds} pantalla(s) de cocina, ${cop(p.ventasMesCop)} en ventas al mes,
    ${nf(p.transaccionesMes)} transacciones, ${nf(p.porcentajeDigital)} % con medio digital.</p>
  <p>No son precios ni cotizaciones: son cuentas hechas con tarifas publicadas y con los supuestos
    escritos junto a cada monto. El software y el procesamiento de pagos no se suman.</p>
  ${capa("software", "Software")}
  ${capa("pagos", "Procesamiento de pagos")}
  ${
    faltan.length
      ? `<h3>No calculable con información pública</h3>
  <table class="data compact">
    <caption>Proveedores sin costo calculable en el perfil ${esc(perfil)}</caption>
    <thead><tr><th scope="col" class="w-prov">Proveedor</th><th scope="col">Qué falta</th></tr></thead>
    <tbody>${faltan
      .map(
        ({ c, x }) =>
          `<tr><th scope="row">${esc(c.nombre)}</th><td class="detail">${esc(x.motivo)}<br><span class="tiny muted">${fuenteLinea(
            x.url,
            x.fecha,
            otrasFuentes(x),
          )}</span></td></tr>`,
      )
      .join("")}</tbody>
  </table>`
      : ""
  }
</section>`;
}

/**
 * La comisión que MESAPAY declara para su datáfono. Va en su propio bloque,
 * rotulada como declaración y con su fecha: no es una tarifa leída de una
 * página pública como las demás de esta sección. Lo que la declaración no
 * especifica se nombra, y no se rellena.
 */
function comisionMesapay() {
  const d = ESTUDIO.mesapay.comisionPagos;
  if (!d) {
    return `<p class="tiny muted">MESAPAY no publica su comisión de pagos.</p>`;
  }
  const pendientes = enumerarNi((d.pendientes ?? []).map((k) => PENDIENTE_LABEL[k]).filter(Boolean));
  return `
  <div class="declarado">
    <p class="tiny code-label">Dato declarado por MESAPAY</p>
    <p><strong>MESAPAY</strong> — ${nf(d.tasa, 1)} % en ${esc(d.franquicias)}, cobrando con
      ${esc(d.canal)}.</p>
    ${
      pendientes
        ? `<p class="tiny">La declaración de MESAPAY no especifica ${esc(
            pendientes,
          )}. El estudio no los publica ni los supone.</p>`
        : ""
    }
    <p class="tiny muted">Declarado por MESAPAY el ${fechaLarga(d.fecha)}. No es una tarifa tomada
      de una página pública, como las demás de esta sección. Con una sola tasa no se puede calcular
      lo que costaría procesar los pagos de un perfil, así que MESAPAY no aparece en los ejemplos
      de costo.</p>
  </div>`;
}

function tablaComisiones() {
  const enWeb = new Set(web.map((c) => c.id));
  const bloques = ESTUDIO.comisiones.proveedores
    .map((p) => ({ p, filas: p.filas.filter((f) => f.enWeb && !f.esCargoSoftware) }))
    .filter(({ p, filas }) => enWeb.has(p.competidorId) && filas.length)
    .sort((a, b) => a.p.proveedor.localeCompare(b.p.proveedor, "es"))
    .map(({ p, filas: suyas }) => {
      const equipos = [...new Set(suyas.map((f) => f.hardware).filter(Boolean))];
      // Una tarifa la acredita SU página, no la primera del proveedor: el
      // abono inmediato de Bold y el Gateway de Wompi viven cada uno en la
      // suya. El número va en la fila y la lista completa, bajo la tabla.
      const fuentes = [];
      for (const f of suyas) {
        if (f.url && !fuentes.some(([u]) => u === f.url)) fuentes.push([f.url, f.fecha]);
      }
      const filas = suyas
        .map(
          (f) => `<tr>
          <th scope="row">${esc(f.medio)} ${ref(f.url)}<br><span class="tiny muted">${esc(f.canal)}</span></th>
          <td class="tasa">${esc(f.tasa) || '<span class="muted">—</span>'}</td>
          <td class="num">${
            f.fijo === ""
              ? '<span class="muted">No consta</span>'
              : Number(f.fijo) === 0
                ? '<span class="muted">Sin tarifa fija</span>'
                : `${esc(f.fijo)} ${esc(f.monedaFija)}`
          }</td>
          <td class="tiny">${esc(f.iva) || '<span class="muted">No consta</span>'}</td>
          <td class="tiny">${esc(f.plazoAbono) || '<span class="muted">No consta</span>'}</td>
        </tr>`,
        )
        .join("");
      return `
      <h3>${esc(p.proveedor)}</h3>
      ${equipos.map((e) => `<p class="tiny muted">${esc(e)}</p>`).join("")}
      <table class="data compact">
        <caption>Comisiones publicadas por ${esc(p.proveedor)}</caption>
        <thead><tr>
          <th scope="col" class="w-medio">Medio de pago y canal</th>
          <th scope="col" class="w-tasa">Tasa publicada</th>
          <th scope="col" class="w-fijo">Fijo</th>
          <th scope="col" class="w-cond">IVA según el proveedor</th>
          <th scope="col" class="w-cond">Plazo de abono</th>
        </tr></thead>
        <tbody>${filas}</tbody>
      </table>
      ${fuentes.map(([u, d]) => `<p class="tiny muted">${fuenteLinea(u, d)}</p>`).join("")}`;
    })
    .join("");

  const grupos = [
    ["Bancos adquirentes", ESTUDIO.comisiones.reportes.filter((r) => r.tipo === "reporte de banco")],
    ["Agregadores", ESTUDIO.comisiones.reportes.filter((r) => r.tipo === "reporte de agregador")],
  ].filter(([, filas]) => filas.length);
  const primero = grupos[0]?.[1][0];
  const reportes = grupos
    .map(
      ([titulo, filas]) => `
      <h3>${titulo}</h3>
      ${[...new Set(filas.map((r) => r.notas).filter(Boolean))]
        .map((n) => `<p class="tiny muted">${esc(n)}</p>`)
        .join("")}
      <table class="data compact">
        <caption>Comisiones reportadas por entidad</caption>
        <thead><tr>
          <th scope="col" class="w-entidad">Entidad</th>
          <th scope="col" class="w-entidad">Banco reportante</th>
          <th scope="col" class="w-trio">Crédito: mín. / máx. / prom.</th>
          <th scope="col" class="w-trio">Débito: mín. / máx. / prom.</th>
          <th scope="col" class="w-hoja">Hoja y celdas</th>
        </tr></thead>
        <tbody>${filas
          .map((r) => {
            // Siempre tres posiciones; el hueco se nombra «sin dato».
            const trio = (x) => [x.min, x.max, x.promedio].map((v) => v || "sin dato").join(" / ");
            return `<tr>
            <th scope="row">${esc(r.entidad)}</th>
            <td>${esc(r.bancoReportante)}</td>
            <td class="num w-trio">${esc(trio(r.credito))}</td>
            <td class="num w-trio">${esc(trio(r.debito))}</td>
            <td class="tiny muted">${esc(r.hoja)} · ${esc(r.celdasCredito)} / ${esc(r.celdasDebito)}</td>
          </tr>`;
          })
          .join("")}</tbody>
      </table>`,
    )
    .join("");

  return `
<section class="page">
  <h2>Comisiones de pago</h2>
  <p>Las cobra quien procesa el pago, no quien vende el software. Se publican tal como las publica
    cada proveedor, sin añadirles impuestos.</p>
  ${comisionMesapay()}
  <p class="tiny muted">Las tarifas publicadas pueden no incluir impuestos ni retenciones;
    consúltalo con tu contador.</p>
  ${bloques}
  ${
    reportes
      ? `<h2 style="margin-top:14pt">Observaciones del reporte regulatorio</h2>
  <p>Cada fila es lo que una entidad reportó para un trimestre, una red, un producto y un segmento.
    No es una tarifa ofrecida a un restaurante, las filas no se promedian entre sí y no se ordenan
    como un ranking.</p>
  <p class="tiny muted">${esc(
    [primero?.red, primero?.producto, primero?.segmento, primero?.periodo, primero?.metrica]
      .filter(Boolean)
      .join(" · "),
  )}<br>${fuenteLinea(primero?.url, primero?.fecha)}</p>
  ${reportes}`
      : ""
  }
</section>`;
}

function matriz(lista, titulo, subtitulo) {
  const tablas = ESTUDIO.bloques
    .map((b) => {
      const funcs = b.funcionalidades.filter((f) => f.tipo === "enum");
      if (!funcs.length) return "";
      const leyenda = funcs
        .map((f) => `<span class="code">${esc(f.id)}</span> ${esc(f.nombre)}`)
        .join(" · ");
      const fila = (nombre, celdas, clase = "") =>
        `<tr class="${clase}"><th scope="row">${esc(nombre)}</th>${funcs
          .map((f) => {
            const cell = celdas[f.id];
            const v = cell.valor;
            return `<td class="glifo" title="${esc(cell.evidencia ?? cell.nota ?? "")}">${GLIFO[v] ?? "?"}<span class="sr">${VALOR_LABEL[v] ?? v}</span></td>`;
          })
          .join("")}</tr>`;
      // Cobertura sobre las filas y columnas que ESTA tabla muestra: el
      // anexo internacional tiene seis proveedores, no los veintiséis de la
      // comparación colombiana.
      const celdasBloque = funcs.length * lista.length;
      const acreditadasBloque = lista.reduce(
        (n, c) =>
          n +
          funcs.filter((f) => {
            const v = c.funcionalidades[f.id]?.valor;
            return v && v !== "no_verificado";
          }).length,
        0,
      );
      // Agrupados por funcionalidad, no por proveedor: leer juntos todos
      // los «parcial» de la misma función dice mucho más.
      // Evidencia de CADA celda documentada, no sólo de los «parcial»: el
      // alcance de un «no» (Siigo E2 se refiere a dos planes) cambia lo que
      // el lector entiende, y sin referencia el PDF no se puede comprobar.
      const evidencias = funcs
        .flatMap((f) =>
          lista
            .map((c) => ({ c, f, cell: c.funcionalidades[f.id] }))
            .filter(
              (x) =>
                x.cell &&
                x.cell.valor !== "no_verificado" &&
                (x.cell.alcance || x.cell.citaTextual),
            ),
        )
        .map(
          ({ c, f, cell }) =>
            `<li>${esc(f.id)} · <strong>${esc(c.nombre)}</strong> · ${
              VALOR_LABEL[cell.valor] ?? cell.valor
            }${cell.alcance ? `: ${esc(cell.alcance)}` : ""}${
              cell.citaTextual ? ` <em>«${esc(cell.citaTextual)}»</em>` : ""
            } ${ref(cell.url)}${cell.urlAdicional ? ` ${ref(cell.urlAdicional)}` : ""}</li>`,
        )
        .join("");
      return `
      <div class="bloque">
      <h3>Bloque ${esc(b.id)} · ${BLOQUES[b.id] ?? ""}</h3>
      <p class="tiny muted">${nf(acreditadasBloque)} de ${nf(
        celdasBloque,
      )} celdas de este bloque tienen documentación pública; ${nf(
        celdasBloque - acreditadasBloque,
      )} no.</p>
      <p class="tiny muted legend-row">${leyenda}</p>
      <table class="data matrix">
        <caption>Bloque ${esc(b.id)}: ${BLOQUES[b.id] ?? ""}</caption>
        <thead><tr><th scope="col" class="w-prov">Proveedor</th>${funcs
          .map((f) => `<th scope="col" class="glifo">${esc(f.id)}</th>`)
          .join("")}</tr></thead>
        <tbody>
          ${fila("MESAPAY", ESTUDIO.mesapay.funcionalidades, "mesapay")}
          ${lista.map((c) => fila(c.nombre, c.funcionalidades)).join("")}
        </tbody>
      </table>
      <p class="tiny muted">MESAPAY en este bloque:</p>
      <ul class="tiny">${funcs
        .map((f) => ESTUDIO.mesapay.funcionalidades[f.id] && { f, cell: ESTUDIO.mesapay.funcionalidades[f.id] })
        .filter(Boolean)
        .map(
          ({ f, cell }) =>
            `<li>${esc(f.id)} · ${VALOR_LABEL[cell.valor] ?? cell.valor}: ${esc(cell.nota)}</li>`,
        )
        .join("")}</ul>
      ${
        evidencias
          ? `<p class="tiny muted">Evidencia de las celdas documentadas de este bloque. El número entre corchetes remite al anexo C.</p><ul class="tiny">${evidencias}</ul>`
          : ""
      }
      </div>`;
    })
    .join("");

  return `
<section class="page">
  <h2>${titulo}</h2>
  ${subtitulo ? `<p>${subtitulo}</p>` : ""}
  <p class="tiny muted">La fila de MESAPAY sale de revisar su propio producto; las de los demás,
    sólo de lo que publican. Por eso MESAPAY tiene todas las celdas resueltas y los demás no: es
    una diferencia de documentación disponible, no de producto.</p>
  <table class="data compact legend">
    <caption>Cómo leer la matriz</caption>
    <thead><tr><th scope="col">Símbolo</th><th scope="col">Valor</th><th scope="col">Qué significa</th></tr></thead>
    <tbody>
      <tr><td class="glifo">${GLIFO.si}</td><th scope="row">Sí</th><td>La fuente del proveedor lo afirma.</td></tr>
      <tr><td class="glifo">${GLIFO.parcial}</td><th scope="row">Parcial</th><td>Lo hace con un alcance menor que el de la funcionalidad descrita.</td></tr>
      <tr><td class="glifo">${GLIFO.no}</td><th scope="row">No</th><td>Hay una fuente del proveedor que lo excluye expresamente.</td></tr>
      <tr><td class="glifo">${GLIFO.no_verificado}</td><th scope="row">No verificado</th><td>No encontramos documentación pública que lo confirme o lo descarte. No significa que el proveedor no lo haga.</td></tr>
    </tbody>
  </table>
  ${tablas}
</section>`;
}

function textoLibre(lista) {
  const secciones = textoFuncs
    .map(
      (f) => `
      <h3>${esc(f.id)} · ${esc(f.nombre)}</h3>
      <table class="data compact">
        <caption>${esc(f.nombre)} por proveedor</caption>
        <thead><tr><th scope="col" class="w-prov">Proveedor</th><th scope="col">Lo que publica</th></tr></thead>
        <tbody>
          <tr class="mesapay"><th scope="row">MESAPAY</th><td class="detail">${esc(ESTUDIO.mesapay.funcionalidades[f.id].nota)}</td></tr>
          ${lista
            .map((c) => {
              const v = c.funcionalidades[f.id].valor;
              const texto =
                v === "no_verificado"
                  ? '<span class="muted">No encontramos documentación pública sobre este punto.</span>'
                  : esc(v);
              return `<tr><th scope="row">${esc(c.nombre)}</th><td class="detail">${texto} ${ref(
                c.funcionalidades[f.id].url,
              )}</td></tr>`;
            })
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
    <li>Cada dato sale de donde lo publica quien lo sostiene: la documentación del proveedor
      (precios, producto o ayuda); un registro público cuando el dato no es suyo, como el reporte
      de Credibanco o la tasa de cambio de Datos Abiertos; una fuente secundaria, identificada
      como tal, cuando no hay otra; y la declaración de MESAPAY, rotulada como declaración, para
      su propia comisión.</li>
    <li>Toda cifra publicada lleva su enlace y la fecha en que se consultó. Sólo va entre comillas
      lo que aparece literal en la fuente.</li>
    <li>Una funcionalidad es «no» sólo cuando hay una fuente del proveedor que la excluye
      expresamente. Sin documentación pública, la celda queda en «no verificado», que no es un «no».</li>
    <li>No se llenaron formularios, no se pidieron demos ni cotizaciones, y no se compartió
      información de MESAPAY con ningún proveedor.</li>
    <li>No se publica un «costo total» por competidor. Se publican los precios tal como están y,
      aparte, ejemplos de costo recurrente con sus supuestos escritos al lado.</li>
    <li>A las comisiones de pago no se les añade ningún impuesto: se publican como las publica el
      proveedor.</li>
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
        <th scope="row">${esc(p.id)} · ${PERFIL_NOMBRE[p.id] ?? ""}</th>
        <td class="num">${nf(p.sedes)}</td><td class="num">${nf(p.mesas)}</td>
        <td class="num">${nf(p.cajas)}</td><td class="num">${nf(p.usuarios)}</td>
        <td class="num">${nf(p.kds)}</td><td class="num">${cop(p.ventasMesCop)}</td>
        <td class="num">${nf(p.transaccionesMes)}</td><td class="num">${nf(p.porcentajeDigital)} %</td>
      </tr>`,
      )
      .join("")}</tbody>
  </table>

  <p class="tiny muted">Equiparar transacciones, pedidos y documentos electrónicos es un supuesto
    de modelización: un restaurante puede emitir o cobrar un número distinto de cada uno.</p>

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
    <li>Los proveedores que no publican tarifas para Colombia quedan sin precio; no se les asignó
      una cifra de otro país.</li>
    <li>No incluye reseñas, calificaciones ni opiniones de usuarios.</li>
    <li>Las funcionalidades de MESAPAY salen de una revisión de su propio producto, no de una
      auditoría externa.</li>
    <li>Una celda en «no verificado» no describe al proveedor: describe lo que no encontramos
      publicado.</li>
  </ul>

  <h3>Cobertura de este estudio</h3>
  <table class="data compact">
    <caption>Celdas con y sin documentación pública, por bloque</caption>
    <thead><tr><th scope="col" class="w-prov">Bloque</th><th scope="col" class="w-num">Con documentación</th><th scope="col" class="w-num">Sin documentación</th></tr></thead>
    <tbody>${ESTUDIO.resumen.coberturaBloques
      .map(
        (b) =>
          `<tr><th scope="row">${esc(b.bloque)} · ${BLOQUES[b.id] ?? BLOQUES[b.bloque] ?? ""}</th><td class="num">${nf(
            b.acreditadas,
          )}</td><td class="num">${nf(b.noVerificadas)}</td></tr>`,
      )
      .join("")}</tbody>
  </table>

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
          ${
            // Una fila vacía no informa de nada: el país de origen no está
            // acreditado para ninguno de estos proveedores.
            c.paisOrigen ? `<tr><th scope="row">País de origen</th><td>${esc(c.paisOrigen)}</td></tr>` : ""
          }
          <tr><th scope="row">Opera en Colombia</th><td>${VALOR_LABEL[c.operaColombia] ?? esc(c.operaColombia)}</td></tr>
          <tr><th scope="row">Opera en México</th><td>${VALOR_LABEL[c.operaMexico] ?? esc(c.operaMexico)}</td></tr>
          ${c.planes
            .map(
              (p) => `<tr><th scope="row">${esc(p.plan)}${
                p.unidad ? `<br><span class="tiny muted">por ${esc(p.unidad)}</span>` : ""
              }</th><td class="detail">${
                p.precio !== null
                  ? `<strong>${p.tipoPrecio === "desde" ? "desde " : ""}${esc(
                      importe(p.precio, p.moneda),
                    )}</strong>${p.periodo ? ` · ${esc(p.periodo)}` : ""}`
                  : esc(p.precioTexto || "No publica la tarifa")
              }${p.pais ? ` · ${esc(p.pais)}` : ""}${
                p.incluye ? `<br><span class="tiny muted">Incluye: ${esc(p.incluye)}</span>` : ""
              }${p.limites ? `<br><span class="tiny muted">Límites: ${esc(p.limites)}</span>` : ""}${
                p.descuentoAnual
                  ? `<br><span class="tiny muted">Descuento anunciado: ${esc(p.descuentoAnual)}</span>`
                  : ""
              }${
                p.notaVerificacion
                  ? `<br><span class="tiny muted">Condición: ${esc(p.notaVerificacion)}</span>`
                  : ""
              }${
                p.citaTextual && p.precio !== null
                  ? `<br><em class="tiny">«${esc(p.citaTextual)}»</em>`
                  : ""
              }<br><span class="tiny muted">${fuenteLinea(
                p.url,
                p.fecha,
                // El anexo no convierte a pesos, así que la tasa de cambio
                // no es fuente de nada que esta fila imprima.
                otrasFuentes(p, ["precio_cop_equiv"]),
              )}</span></td></tr>`,
            )
            .join("")}
          ${perfiles
            .map((perfil) => {
              const x = c.costos[perfil];
              const valor = x.esEjemplo
                ? `<strong>${cop(x.monto)} COP</strong><br><span class="tiny muted">${esc(x.condiciones)}</span>`
                : `<span class="muted">No calculable con información pública</span>${
                    x.motivo ? `<br><span class="tiny muted">${esc(x.motivo)}</span>` : ""
                  }`;
              return `<tr><th scope="row">Perfil ${esc(perfil)}</th><td class="detail">${valor}</td></tr>`;
            })
            .join("")}
        </tbody>
      </table>`,
    )
    .join("");

  return `
<section class="page">
  <h2>Anexo A · Proveedores sin oferta colombiana acreditada</h2>
  <p>Son proveedores sin oferta colombiana acreditada en este estudio: no encontramos una tarifa
    publicada para el país, o no operan aquí. Por eso no entran en las comparaciones de costo de
    las secciones anteriores ni en la versión en línea. Cada fila conserva su mercado, su tipo de
    precio, su unidad, su condición y su fuente, igual que las ofertas colombianas.</p>
  ${fichas}
  ${matriz(referencia, "Matriz de los proveedores de referencia", "")}
</section>`;
}

/**
 * Ofertas que un proveedor presente en Colombia publica para otros países.
 * No entran en la comparación colombiana —el estudio promete no atribuir
 * una cifra de otro país— pero se conservan aquí con su país y su moneda.
 */
function anexoOfertasExtranjeras() {
  const filas = web
    .flatMap((c) => c.planes.filter((p) => !p.enWeb).map((p) => ({ c, p })))
    .map(
      ({ c, p }) => `<tr>
      <th scope="row" class="w-oferta">${esc(c.nombre)}<br><span class="tiny muted">${esc(p.plan)}</span></th>
      <td class="w-pais">${esc(p.pais)}</td>
      <td class="num w-precio">${
        p.precio === null
          ? `<span class="muted">${esc(p.precioTexto || "No publica la tarifa")}</span>`
          : `${p.tipoPrecio === "desde" ? "desde " : ""}${esc(importe(p.precio, p.moneda))}`
      }${p.periodo ? `<br><span class="tiny muted">${esc(p.periodo)}</span>` : ""}${
        p.unidad ? `<br><span class="tiny muted">por ${esc(p.unidad)}</span>` : ""
      }</td>
      <td class="tiny">${
        [
          p.notaVerificacion ? `Condición: ${esc(p.notaVerificacion)}` : "",
          p.descuentoAnual ? `Descuento anunciado: ${esc(p.descuentoAnual)}` : "",
        ]
          .filter(Boolean)
          .join("<br>") || '<span class="muted">—</span>'
      }</td>
      <td class="tiny muted">${fuenteLinea(p.url, p.fecha, otrasFuentes(p, ["precio_cop_equiv"]))}</td>
    </tr>`,
    )
    .join("");
  const comisiones = ESTUDIO.comisiones.proveedores
    .flatMap((prov) => prov.filas.filter((f) => !f.enWeb).map((f) => ({ prov, f })))
    .map(
      ({ prov, f }) => `<tr>
      <th scope="row" class="w-oferta">${esc(prov.proveedor)}${
        // Square publica dos tarifas para los mismos planes: sin el medio,
        // la fila de 2.60 % y la de 3.30 % son indistinguibles.
        f.medio ? `<br><span class="tiny">${esc(f.medio)}</span>` : ""
      }<br><span class="tiny muted">${esc(f.canal)}</span></th>
      <td class="w-pais">${esc(f.pais)}</td>
      <td class="num w-precio">${esc(f.tasa) || '<span class="muted">No consta</span>'}${
        f.fijo ? `<br><span class="tiny muted">${esc(f.fijo)} ${esc(f.monedaFija)}</span>` : ""
      }</td>
      <td class="tiny muted">${fuenteLinea(f.url, f.fecha)}</td>
    </tr>`,
    )
    .join("");
  if (!filas && !comisiones) return "";

  return `
<section class="page">
  <h2>Anexo B · Ofertas publicadas para otros países</h2>
  <p>Este anexo recoge planes y tarifas publicados para los mercados indicados en cada fila. Se
    conservan en su moneda original y se excluyen de la comparación colombiana. Que una oferta
    exista en otro mercado no acredita que se venda en Colombia, y el estudio sólo tiene una tasa
    de cambio con fuente fechada (USD/COP), así que tampoco se convierten.</p>
  ${
    filas
      ? `<h3>Planes</h3>
  <table class="data compact">
    <caption>Planes publicados para otros países</caption>
    <thead><tr><th scope="col" class="w-oferta">Proveedor y plan</th><th scope="col" class="w-pais">País</th><th scope="col" class="w-precio">Precio publicado</th><th scope="col" class="w-condicion">Condiciones</th><th scope="col" class="w-fuente">Fuente</th></tr></thead>
    <tbody>${filas}</tbody>
  </table>`
      : ""
  }
  ${
    comisiones
      ? `<h3>Tarifas de cobro</h3>
  <table class="data compact">
    <caption>Tarifas de cobro publicadas para otros países</caption>
    <thead><tr><th scope="col" class="w-oferta">Proveedor, medio y canal</th><th scope="col" class="w-pais">País</th><th scope="col" class="w-precio">Tarifa publicada</th><th scope="col">Fuente</th></tr></thead>
    <tbody>${comisiones}</tbody>
  </table>`
      : ""
  }
</section>`;
}

function anexoFuentes() {
  return `
<section class="page">
  <h2>Anexo C · Fuentes</h2>
  <p>${ESTUDIO.fuentes.length} fuentes públicas citadas en las secciones anteriores, todas
    consultadas el ${fechaLarga(ESTUDIO.fechaCorte)} o antes. La fecha de cada una es la de su
    última consulta. La comisión propia de MESAPAY no sale de una página pública: es una
    declaración, y así figura en su sección.</p>
  <table class="data compact">
    <caption>Fuentes del estudio con su fecha de consulta</caption>
    <thead><tr><th scope="col" class="w-ref">N.º</th><th scope="col">Fuente</th><th scope="col" class="w-num">Consultada</th><th scope="col" class="w-num">Datos</th></tr></thead>
    <tbody>${ESTUDIO.fuentes
      .map(
        (f) =>
          `<tr id="fuente-${f.ref}"><td class="num">${f.ref}</td><th scope="row" class="url"><a href="${esc(
            f.url,
          )}">${esc(f.url)}</a></th><td class="num">${fechaLarga(f.fecha)}</td><td class="num">${nf(
            f.usos,
          )}</td></tr>`,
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
  font-size: 10.2pt; line-height: 1.45; color: var(--ink); background: #fff;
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
.tiny { font-size: 8.4pt; line-height: 1.4; }
.muted { color: var(--muted); }
.code {
  font-family: 'SF Mono', Menlo, monospace; font-size: 8pt;
  letter-spacing: 0.06em; color: var(--muted);
}
.url { font-family: 'SF Mono', Menlo, monospace; font-size: 8pt; word-break: break-all; font-weight: normal; }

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
table.data { width: 100%; border-collapse: collapse; margin: 6pt 0 10pt; font-size: 9pt; }
table.data caption { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
table.data thead { display: table-header-group; break-after: avoid; }
/* El encabezado no se queda solo al pie de una página: la primera fila del
   cuerpo no abre página nueva por su cuenta. Las continuaciones siguen
   repitiendo el encabezado. */
table.data tbody tr:first-child { break-before: avoid; }
table.data tfoot { display: table-footer-group; }
table.data tr { break-inside: avoid; page-break-inside: avoid; }
table.data th, table.data td {
  border-bottom: 0.6pt solid var(--hairline); padding: 3.4pt 4pt; text-align: left; vertical-align: top;
}
table.data thead th {
  border-bottom: 1pt solid var(--ink); background: var(--cream); font-size: 8pt;
  text-transform: uppercase; letter-spacing: 0.07em; color: var(--ink-3); font-weight: normal;
}
table.data tbody th { font-weight: bold; }
table.data .num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
/* Dentro de una celda numérica, la letra pequeña (la periodicidad, el
   equivalente en pesos) sí parte línea: es texto, no cifra. */
table.data .num .tiny { white-space: normal; display: inline-block; }
table.data .detail { font-size: 8.4pt; line-height: 1.42; color: var(--ink-3); overflow-wrap: anywhere; }
table.data.compact th, table.data.compact td { padding: 2.6pt 4pt; }
table.data .w-prov { width: 48mm; }
table.data .w-num { width: 22mm; }
table.data .w-ref { width: 10mm; }
/* Comisiones: cinco columnas que suman el ancho útil (182 mm). La tasa y
   las condiciones parten línea —si no, un URL sin espacios empuja el IVA y
   el plazo fuera del papel, que es como se perdieron las 13 filas de Bold. */
table.data .w-medio { width: 42mm; }
table.data .w-tasa { width: 24mm; }
table.data .w-fijo { width: 18mm; }
table.data .w-cond { width: 49mm; }
table.data td.tasa {
  text-align: right; font-variant-numeric: tabular-nums; overflow-wrap: anywhere;
}
table.data td.tiny, table.data th.tiny { overflow-wrap: anywhere; }
/* Reporte regulatorio: dos tríos de cifras y la celda de origen. */
table.data .w-entidad { width: 40mm; }
table.data .w-trio { width: 26mm; white-space: normal; }
table.data .w-hoja { width: 28mm; }
/* Anexo de ofertas de otros países. */
table.data .w-oferta { width: 40mm; }
table.data .w-pais { width: 22mm; }
table.data .w-precio { width: 26mm; }
table.data .w-condicion { width: 42mm; }
table.data .w-fuente { width: 38mm; }
a { color: inherit; text-decoration: none; }
.ref { font-size: 0.85em; vertical-align: super; color: var(--terracotta); }
.hallazgos { margin: 8pt 0; }
.hallazgos > div { break-inside: avoid; margin-bottom: 7pt; }
.hallazgos dt { font-weight: bold; }
.hallazgos dd { margin: 1.5pt 0 0; color: var(--ink-3); }
tr.mesapay > th, tr.mesapay > td { background: var(--cream); }
tr.mesapay > th:first-child { border-left: 1.4pt solid var(--terracotta); }
.declarado {
  border-left: 1.4pt solid var(--terracotta); background: var(--cream);
  padding: 5pt 8pt; margin: 6pt 0 10pt; break-inside: avoid;
}
.declarado p { margin: 0 0 3pt; }
.code-label {
  font-family: 'SF Mono', Menlo, monospace; text-transform: uppercase;
  letter-spacing: 0.1em; color: var(--terracotta);
}

/* Matriz */
/* El bloque puede partirse entre páginas: con el documento a tamaño natural,
   obligarlo a no partirse dejaba media página en blanco antes de cada uno.
   El título sigue pegado a su tabla por el break-after de h3. */
table.matrix { font-size: 8.6pt; }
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
    hallazgos(),
    tablaPrecios(),
    ...perfiles.map((p) => tablaEjemplos(p)),
    tablaComisiones(),
    matriz(
      web,
      `Matriz de funcionalidades · ${web.length} proveedores que operan en Colombia`,
      `${enumIds.length} funcionalidades con valor sí, parcial, no o no verificado, más las cuatro de texto libre que van en la sección siguiente.`,
    ),
    textoLibre(web),
    metodologia(),
    anexoReferencia(),
    anexoOfertasExtranjeras(),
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
  const { PDFArray, PDFDict, PDFDocument, PDFName } = await import("pdf-lib");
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

  /**
   * Copiar páginas no copia el catálogo: los destinos con nombre («ir a la
   * fuente 54») se quedaban en el documento de origen y los 556 enlaces
   * internos apuntaban a la nada. Acá se rehacen contra la página ya
   * copiada, que es la única que existe en el documento final.
   */
  const rehacerDestinos = (doc, fuentes) => {
    const destinos = PDFDict.withContext(doc.context);
    for (const { src, paginas } of fuentes) {
      const origen = src.catalog.lookupMaybe(PDFName.of("Dests"), PDFDict);
      if (!origen) continue;
      const indice = new Map(src.getPages().map((pg, i) => [pg.ref.toString(), i]));
      for (const clave of origen.keys()) {
        const destino = origen.lookupMaybe(clave, PDFArray);
        const i = destino && indice.get(destino.get(0).toString());
        if (i === undefined) continue;
        const copia = PDFArray.withContext(doc.context);
        copia.push(paginas[i].ref);
        for (let k = 1; k < destino.size(); k++) copia.push(destino.get(k));
        destinos.set(clave, copia);
      }
    }
    if (destinos.keys().length) doc.catalog.set(PDFName.of("Dests"), destinos);
    return destinos;
  };

  /** Enlaces del documento final, separando los internos de los externos. */
  const contarEnlaces = (doc, destinos) => {
    const conteo = { web: 0, internos: 0, rotos: [] };
    for (const pagina of doc.getPages()) {
      const annots = pagina.node.lookupMaybe(PDFName.of("Annots"), PDFArray);
      if (!annots) continue;
      for (let i = 0; i < annots.size(); i++) {
        const a = annots.lookupMaybe(i, PDFDict);
        const dest = a?.get(PDFName.of("Dest"));
        if (!dest) {
          if (a?.lookupMaybe(PDFName.of("A"), PDFDict)?.get(PDFName.of("URI"))) conteo.web++;
          continue;
        }
        conteo.internos++;
        if (!destinos.get(dest)) conteo.rotos.push(String(dest));
      }
    }
    return conteo;
  };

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
  const copiadas = [];
  for (const fuente of [portadaPdf, cuerpoPdf]) {
    const src = await PDFDocument.load(fuente);
    const paginas = await doc.copyPages(src, src.getPageIndices());
    paginas.forEach((pg) => doc.addPage(pg));
    copiadas.push({ src, paginas });
  }
  const destinos = rehacerDestinos(doc, copiadas);
  const enlaces = contarEnlaces(doc, destinos);
  if (enlaces.rotos.length) {
    throw new Error(
      `${enlaces.rotos.length} enlaces internos quedaron sin destino tras unir el PDF: ` +
        `${[...new Set(enlaces.rotos)].slice(0, 5).join(", ")}…`,
    );
  }
  mkdirSync(dirname(OUT), { recursive: true });
  const bytes = await doc.save();
  writeFileSync(OUT, bytes);

  // El manifiesto deja en el repositorio lo que la suite estándar puede
  // comprobar sin navegador ni Poppler: si el JSON cambia y nadie regenera
  // el PDF, los hashes dejan de cuadrar. Sólo lo escribe la generación que
  // publica; una regeneración a un temporal no lo toca.
  if (OUT === PUBLICADO) {
    const sha = (b) => createHash("sha256").update(b).digest("hex");
    writeFileSync(
      join(ROOT, RUTA_MANIFIESTO),
      `${JSON.stringify(
        {
          comentario:
            "Generado por scripts/build-competencia-pdf.mjs. No se edita a mano: se regenera el PDF.",
          fechaCorte: ESTUDIO.fechaCorte,
          verificado: ESTUDIO.verificado,
          estudio: {
            ruta: "src/content/competencia/estudio.json",
            sha256: sha(readFileSync(join(ROOT, "src/content/competencia/estudio.json"))),
          },
          pdf: {
            ruta: RUTA_PDF,
            sha256: sha(bytes),
            bytes: bytes.length,
            paginas: doc.getPageCount(),
            enlacesWeb: enlaces.web,
            enlacesInternos: enlaces.internos,
            destinos: destinos.keys().length,
          },
        },
        null,
        2,
      )}\n`,
    );
  }

  console.log(
    `✓ ${OUT}\n  ${doc.getPageCount()} páginas · ${enlaces.web} enlaces web · ` +
      `${enlaces.internos} internos sobre ${destinos.keys().length} destinos\n  ` +
      `${web.length} proveedores en Colombia + ` +
      `${referencia.length} sin oferta colombiana acreditada (anexo A), ${ESTUDIO.fuentes.length} fuentes (anexo C).\n  ` +
      (BORRADOR
        ? `Marcado «${MARCA_BORRADOR}» porque estudio.json tiene verificado: false.`
        : "Sin marca de borrador: estudio.json está verificado."),
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
