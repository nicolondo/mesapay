#!/usr/bin/env node
/**
 * Comprobación de artefactos del estudio de competencia.
 *
 *   npm run competencia:artefactos
 *
 * Qué comprueba —leyendo el PDF publicado, no la plantilla—:
 *
 *   1. `estudio.json` corresponde a los CSV de `fuentes/`.
 *   2. El PDF publicado es byte a byte el que generan esos datos.
 *   3. El manifiesto versionado describe esos dos archivos.
 *   4. Cada enlace interno del PDF tiene destino DESPUÉS de unir portada y
 *      cuerpo (copiar páginas no copia el catálogo de destinos).
 *   5. El texto impreso conserva lo que una tabla estrecha puede recortar:
 *      el IVA y el plazo de cada comisión, el «desde» y la condición de
 *      cada plan, el descuento íntegro, las fuentes de cada ejemplo y las
 *      referencias de cada fila comercial.
 *
 * Por qué vive fuera de `npm test`: necesita el Chromium de Playwright y
 * `pdftotext` (Poppler), que no están ni en CI ni en el VPS. La suite
 * estándar comprueba el manifiesto, que no necesita ninguno de los dos.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RUTA_PDF = "public/comparativa/MESAPAY-estudio-competencia-2026-12.pdf";
const RUTA_JSON = "src/content/competencia/estudio.json";
const RUTA_MANIFIESTO = "src/content/competencia/artefactos.json";
const ESTUDIO = JSON.parse(readFileSync(join(ROOT, RUTA_JSON), "utf8"));

const fallos = [];
const hechos = [];
const comprobar = (ok, mensaje, detalle = "") => {
  if (ok) hechos.push(mensaje);
  else fallos.push(detalle ? `${mensaje}\n    ${detalle}` : mensaje);
  return ok;
};
const sha = (b) => createHash("sha256").update(b).digest("hex");
/**
 * El texto extraído parte líneas donde la tabla las parte, y un URL largo
 * se parte hasta a mitad de palabra. Para buscar un valor se comparan las
 * dos cadenas sin espacios: así «https://bold.co/tari fas» sigue siendo el
 * URL que la fila debía imprimir, y un valor ausente sigue estando ausente.
 */
const plano = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const pegado = (s) => String(s ?? "").replace(/\s+/g, "");
const corto = (s, n = 70) => (s.length > n ? `${s.slice(0, n)}…` : s);

/* ---------------------- 1. datos y artefacto al día ---------------------- */

const salidaCheck = execFileSync("node", ["scripts/build-competencia.mjs", "--check"], {
  cwd: ROOT,
  encoding: "utf8",
});
comprobar(salidaCheck.includes("estudio.json al día"), "estudio.json corresponde a los CSV");

const temporal = mkdtempSync(join(tmpdir(), "competencia-"));
const copia = join(temporal, "regenerado.pdf");
try {
  execFileSync("node", ["scripts/build-competencia-pdf.mjs", "--out", copia], {
    cwd: ROOT,
    encoding: "utf8",
  });
  const publicado = readFileSync(join(ROOT, RUTA_PDF));
  comprobar(
    readFileSync(copia).equals(publicado),
    "el PDF publicado es el que generan esos datos",
    "regenera con `node scripts/build-competencia-pdf.mjs`",
  );
} finally {
  rmSync(temporal, { recursive: true, force: true });
}

/* --------------------------- 2. el manifiesto --------------------------- */

const manifiesto = JSON.parse(readFileSync(join(ROOT, RUTA_MANIFIESTO), "utf8"));
const bytesPdf = readFileSync(join(ROOT, RUTA_PDF));
comprobar(manifiesto.estudio.sha256 === sha(readFileSync(join(ROOT, RUTA_JSON))), "el manifiesto apunta al estudio.json actual");
comprobar(manifiesto.pdf.sha256 === sha(bytesPdf), "el manifiesto apunta al PDF publicado");
comprobar(manifiesto.verificado === ESTUDIO.verificado, "el manifiesto refleja el estado de verificación");

/* --------------------- 3. destinos internos del PDF --------------------- */

const { PDFArray, PDFDict, PDFDocument, PDFName } = await import("pdf-lib");
const doc = await PDFDocument.load(bytesPdf);
const destinos = doc.catalog.lookupMaybe(PDFName.of("Dests"), PDFDict);
const nombresDestino = new Set((destinos?.keys() ?? []).map(String));
const rotos = new Set();
let internos = 0;
let web = 0;
for (const pagina of doc.getPages()) {
  const annots = pagina.node.lookupMaybe(PDFName.of("Annots"), PDFArray);
  if (!annots) continue;
  for (let i = 0; i < annots.size(); i++) {
    const a = annots.lookupMaybe(i, PDFDict);
    const dest = a?.get(PDFName.of("Dest"));
    if (!dest) {
      if (a?.lookupMaybe(PDFName.of("A"), PDFDict)?.get(PDFName.of("URI"))) web++;
      continue;
    }
    internos++;
    if (!nombresDestino.has(String(dest))) rotos.add(String(dest));
  }
}
comprobar(
  internos > 0 && rotos.size === 0,
  `los ${internos} enlaces internos resuelven sobre ${nombresDestino.size} destinos`,
  [...rotos].slice(0, 5).join(", "),
);
comprobar(
  manifiesto.pdf.paginas === doc.getPageCount() &&
    manifiesto.pdf.enlacesWeb === web &&
    manifiesto.pdf.enlacesInternos === internos &&
    manifiesto.pdf.destinos === nombresDestino.size,
  "el manifiesto cuenta las páginas y los enlaces que tiene el PDF",
  `manifiesto ${JSON.stringify(manifiesto.pdf)} · real ${JSON.stringify({
    paginas: doc.getPageCount(),
    enlacesWeb: web,
    enlacesInternos: internos,
    destinos: nombresDestino.size,
  })}`,
);

/* ------------------------- 4. el texto impreso ------------------------- */

const crudo = execFileSync("pdftotext", [join(ROOT, RUTA_PDF), "-"], {
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
});
const paginas = crudo.split("\f").map(plano);
const texto = plano(crudo);
const paginasPegadas = paginas.map(pegado);
const enAlgunaPagina = (...trozos) => paginas.some((p) => trozos.every((t) => p.includes(plano(t))));
/**
 * Las palabras con las que se reconoce un valor en el texto extraído.
 * `pdftotext` lee la página por líneas, así que el contenido de una celda
 * sale entrelazado con el de sus vecinas y la cadena completa no se puede
 * buscar. Lo que sí distingue un recorte —el caso de Bold— es que las
 * palabras del valor desaparezcan: si la celda se imprimió fuera del área,
 * no queda ninguna.
 */
const marcas = (valor) => {
  const palabras = [
    ...new Set(
      plano(valor)
        .replace(/https?:\/\/\S+/g, " ")
        .split(/[^\p{L}\p{N}%$.,/-]+/u)
        .filter((w) => w.length >= 6),
    ),
  ].sort((a, b) => b.length - a.length);
  return palabras.length ? palabras.slice(0, 3) : [plano(valor)];
};
/** ¿Está este valor en alguna de estas páginas, aunque la tabla lo haya partido? */
const estaEn = (indices, valor) =>
  marcas(valor).every((m) => indices.some((i) => paginasPegadas[i].includes(pegado(m))));
/**
 * Dónde quedó impreso algo. Devuelve TODAS las páginas que lo contienen:
 * «Plan Avanzado» lo publican varios proveedores, y comprobar sólo en la
 * primera daba por perdido lo que estaba dos páginas más allá.
 */
const paginasCon = (aguja) => {
  const a = pegado(aguja);
  return paginasPegadas.map((p, i) => (p.includes(a) ? i : -1)).filter((i) => i >= 0);
};
/**
 * Igual, pero por palabras: una celda larga sale entrelazada con sus
 * vecinas y su cadena completa no aparece en ninguna página, aunque todas
 * sus palabras sí.
 */
const paginasConPalabras = (aguja) => {
  const ms = marcas(aguja).map(pegado);
  return paginasPegadas.map((p, i) => (ms.every((m) => p.includes(m)) ? i : -1)).filter((i) => i >= 0);
};
/** El importe tal como lo compone el PDF (miles con coma, decimales con punto). */
const grupos = new Intl.NumberFormat("en-US");
const importe = (valor, moneda) => {
  const code = (moneda || "COP").trim().toUpperCase();
  return code === "COP"
    ? `$${grupos.format(Math.round(valor))} COP`
    : `${grupos.format(valor)} ${code}`;
};

// La marca de borrador, exactamente cuando toca.
comprobar(
  ESTUDIO.verificado ? !texto.includes("BORRADOR") : texto.includes("BORRADOR"),
  `la marca de borrador ${ESTUDIO.verificado ? "no aparece" : "aparece"} en el PDF`,
);

// Convención de números de la casa: coma de miles, punto decimal. Las citas
// literales conservan el formato de la fuente y son la única excepción.
{
  const PUNTO_MILES = /(?<![\w.,])\d{1,3}(?:\.\d{3})+(?![\d.,])/g;
  const COMA_DECIMAL = /(?<![\w.,])\d+,\d{1,2}(?![\d.,])/g;
  const citas = crudo.match(/«[^»]*»/gs) ?? [];
  const enCita = (t) => citas.some((c) => c.includes(t));
  const fuera = new Set();
  for (const m of crudo.match(PUNTO_MILES) ?? []) if (!enCita(m)) fuera.add(m);
  for (const m of crudo.match(COMA_DECIMAL) ?? []) if (!enCita(m)) fuera.add(m);
  comprobar(fuera.size === 0, "ningún número propio del PDF usa punto de miles o coma decimal", [...fuera].join(" "));
}

// Nada de estado interno en un documento que se publica.
{
  const prohibidas = ["el dueño", "todavía no ha comunicado", "aún no ha comunicado", "lo fijará", "pendiente_confirmar"];
  const vistas = prohibidas.filter((f) => texto.toLowerCase().includes(f.toLowerCase()));
  comprobar(vistas.length === 0, "el PDF no habla de decisiones internas", vistas.join(", "));
}

// Los anexos se llaman igual en todo el documento.
comprobar(!/anexo D/i.test(texto), "ningún texto remite a un «anexo D» inexistente");
comprobar(
  enAlgunaPagina("Anexo A · Proveedores sin oferta colombiana acreditada") &&
    enAlgunaPagina("Anexo B · Ofertas publicadas para otros países") &&
    enAlgunaPagina("Anexo C · Fuentes"),
  "los tres anexos llevan su letra y su título",
);

// Comisiones: el IVA y el plazo de cada fila, en la página de su fila.
{
  const perdidas = [];
  for (const prov of ESTUDIO.comisiones.proveedores) {
    for (const f of prov.filas.filter((x) => x.enWeb && !x.esCargoSoftware)) {
      const donde = paginasCon(f.canal);
      if (!donde.length) {
        perdidas.push(`${prov.proveedor} · ${corto(f.canal)}: no se imprimió`);
        continue;
      }
      const enSuPagina = (v) => estaEn(donde, v);
      for (const [campo, valor] of [
        ["IVA", f.iva],
        ["plazo", f.plazoAbono],
      ]) {
        if (valor && !enSuPagina(valor)) {
          perdidas.push(`${prov.proveedor} · ${corto(f.canal)}: falta el ${campo} «${corto(valor, 40)}»`);
        }
      }
      const n = ESTUDIO.fuentes.find((s) => s.url === f.url)?.ref;
      if (n && !enSuPagina(`[${n}]`)) {
        perdidas.push(`${prov.proveedor} · ${corto(f.canal)}: falta su referencia [${n}]`);
      }
    }
  }
  comprobar(perdidas.length === 0, "cada comisión imprime su IVA, su plazo y su fuente", perdidas.slice(0, 8).join("\n    "));
}

// Precios: el descuento anunciado, íntegro, y el «desde» de cada plan.
{
  const perdidas = [];
  for (const c of ESTUDIO.competidores) {
    for (const p of c.planes) {
      const donde = paginasCon(p.plan);
      if (!donde.length) continue;
      const enSuPagina = (v) => estaEn(donde, v);
      if (p.descuentoAnual && !enSuPagina(p.descuentoAnual)) {
        perdidas.push(`${c.nombre} · ${p.plan}: descuento recortado`);
      }
      if (
        p.tipoPrecio === "desde" &&
        p.precio !== null &&
        !enSuPagina(`desde ${importe(p.precio, p.moneda)}`)
      ) {
        perdidas.push(`${c.nombre} · ${p.plan}: precio inicial sin «desde»`);
      }
      if (p.notaVerificacion && !enSuPagina(p.notaVerificacion)) {
        perdidas.push(`${c.nombre} · ${p.plan}: condición recortada`);
      }
    }
  }
  comprobar(perdidas.length === 0, "cada plan imprime su descuento, su «desde» y su condición", perdidas.slice(0, 8).join("\n    "));
}

// Ejemplos de costo: todas sus fuentes, en la página del ejemplo.
{
  const perdidas = [];
  const refDe = (u) => ESTUDIO.fuentes.find((s) => s.url === u)?.ref;
  for (const c of ESTUDIO.competidores) {
    for (const [perfil, x] of Object.entries(c.costos ?? {})) {
      if (!x?.condiciones) continue;
      const donde = paginasCon(x.condiciones.slice(0, 60));
      if (!donde.length) continue;
      const urls = new Set([x.urlAdicional, ...Object.values(x.fuentesPorCampo ?? {})].filter(Boolean));
      urls.delete(x.url);
      for (const u of urls) {
        const n = refDe(u);
        if (n && !estaEn(donde, `[${n}]`)) {
          perdidas.push(`${c.nombre} · ${perfil}: falta la fuente [${n}]`);
        }
      }
    }
  }
  comprobar(perdidas.length === 0, "cada ejemplo de costo imprime todas sus fuentes", perdidas.slice(0, 8).join("\n    "));
}

// Anexo B: cada tarifa extranjera dice qué medio de pago cobra. Square
// publica dos para los mismos planes y sin el medio son indistinguibles.
{
  const perdidas = [];
  for (const prov of ESTUDIO.comisiones.proveedores) {
    for (const f of prov.filas.filter((x) => !x.enWeb)) {
      const donde = paginasConPalabras(f.canal);
      if (!donde.length) {
        perdidas.push(`${prov.proveedor} · ${corto(f.canal)}: no se imprimió`);
        continue;
      }
      if (f.medio && !estaEn(donde, f.medio)) {
        perdidas.push(`${prov.proveedor} · ${corto(f.canal)}: falta el medio «${corto(f.medio, 40)}»`);
      }
      if (f.fijo && !estaEn(donde, `${f.fijo} ${f.monedaFija}`)) {
        perdidas.push(`${prov.proveedor} · ${corto(f.canal)}: falta el fijo ${f.fijo}`);
      }
    }
  }
  comprobar(
    perdidas.length === 0,
    "cada tarifa de otro país dice qué medio de pago cobra",
    perdidas.slice(0, 8).join("\n    "),
  );
}

// Ninguna tabla deja su encabezado al pie de una página sin filas: si la
// última línea de una página es el encabezado que se repite entero al
// principio de la siguiente, esa página no imprimió ni una fila.
{
  const RUIDO = [
    /^Estudio de costos y funcionalidades/,
    /^Corte /,
    /^MESAPAY · mesapay\.co/,
    /^Página \d+ de \d+/,
  ];
  const utiles = crudo
    .split("\f")
    .map((pg) =>
      pg
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !RUIDO.some((r) => r.test(l))),
    );
  const huerfanos = [];
  for (let i = 0; i < utiles.length - 1; i++) {
    const a = utiles[i];
    const b = utiles[i + 1];
    let repetidas = 0;
    for (let n = 1; n <= Math.min(a.length, b.length, 14); n++) {
      if (a.slice(-n).every((l, k) => l === b[k])) repetidas = n;
    }
    if (repetidas >= 2) huerfanos.push(`pág ${i + 1}: ${a.slice(-repetidas).join(" / ").slice(0, 90)}`);
  }
  comprobar(
    huerfanos.length === 0,
    "ninguna página termina con un encabezado de tabla sin filas",
    huerfanos.slice(0, 5).join("\n    "),
  );
}

// El alcance del anexo B es la fila, no el proveedor: Square y Toast no
// operan en Colombia según sus propias fichas de este estudio.
comprobar(
  !/que también opera en Colombia/i.test(texto),
  "el anexo de ofertas extranjeras no atribuye operación colombiana",
);

// La declaración propia: su tasa, su fecha y lo que no especifica.
if (ESTUDIO.mesapay.comisionPagos) {
  const d = ESTUDIO.mesapay.comisionPagos;
  comprobar(
    enAlgunaPagina("DATO DECLARADO POR MESAPAY", `${d.tasa.toFixed(1)} % en ${d.franquicias}`),
    "la comisión declarada por MESAPAY se imprime con su rótulo",
  );
  comprobar(
    d.pendientes.length === 0 || texto.includes("La declaración de MESAPAY no especifica"),
    "lo que la declaración no especifica se nombra como tal",
  );
}
comprobar(
  ESTUDIO.mesapay.precios !== null ||
    texto.includes("el estudio no incluye una tarifa de suscripción de MESAPAY"),
  "sin precio propio, el PDF lo dice en lugar de describir una modalidad",
);
comprobar(
  !/mensualidad fija por local/i.test(texto),
  "el PDF no atribuye a MESAPAY una modalidad comercial sin fuente",
);

/* -------------------------------- salida -------------------------------- */

for (const h of hechos) console.log(`  ✓ ${h}`);
if (fallos.length) {
  console.error(`\n✗ ${fallos.length} comprobación(es) de artefactos fallaron:`);
  for (const f of fallos) console.error(`  · ${f}`);
  process.exit(1);
}
console.log(
  `\n✓ artefactos al día: ${doc.getPageCount()} páginas, ${web} enlaces web y ${internos} internos ` +
    `sobre ${nombresDestino.size} destinos.`,
);
