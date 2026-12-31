// Maquetación común de los reportes en PDF de MESAPAY (análisis de ventas y,
// más adelante, los reportes contables). Sin dependencias de ningún reporte:
// recibe textos ya traducidos y cifras ya formateadas (`@/lib/format`), y se
// encarga de que el documento se pueda imprimir o mandar al contador.
//
// Reglas (lo que faltaba en la primera versión del PDF de ventas):
//  - Un único cursor vertical y `need(h)`: nada se pinta sin comprobar antes
//    que cabe; una fila nunca se parte y un título nunca queda solo al final
//    de una página (título + encabezado + 2 filas, o la tabla entera si es
//    corta).
//  - Cabecera completa sólo en la primera página; desde la 2, un encabezado
//    corrido discreto. Pie con el comercio y «Página X de Y» en todas.
//  - Encabezados de tabla en su banda, repetidos al saltar de página, con
//    anchos medidos sobre el contenido: las cifras nunca se cortan; si no
//    caben, la letra baja y, en último caso, la tabla se parte en tramos que
//    repiten la primera columna.
//  - Nada de glifos que la fuente no tenga: flechas y leyendas se dibujan con
//    vectores y cualquier carácter ajeno (emoji en un nombre) se descarta.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { PDFDocument, rgb, type PDFFont, type PDFPage, type RGB } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";

// ── Página carta y estilo ─────────────────────────────────────────────────
// Carta vertical por defecto (como el de ventas); `landscape` para tablas
// anchas (libros, balance de prueba). La geometría vive en cada instancia.
export const PAGE_W = 612;
export const PAGE_H = 792;
export const MX = 44;
export const CW = PAGE_W - MX * 2;
const RUNNING_H = 26;
const FOOTER_Y = 28;
const BOTTOM = 56;
const PAD = 4;
const MIN_FS = 6.4;

export const colors = {
  ink: rgb(0.11, 0.1, 0.09),
  muted: rgb(0.43, 0.42, 0.4),
  rule: rgb(0.85, 0.84, 0.82),
  band: rgb(0.93, 0.92, 0.9),
  zebra: rgb(0.973, 0.968, 0.96),
  tile: rgb(0.978, 0.974, 0.968),
  accent: rgb(0.79, 0.33, 0.18),
  compare: rgb(0.45, 0.47, 0.5),
  good: rgb(0.1, 0.48, 0.27),
  bad: rgb(0.72, 0.16, 0.12),
};

export type Fonts = { regular: PDFFont; bold: PDFFont };

/** Textos fijos del documento, ya traducidos. */
export type ReportLabels = {
  /** Encabezado corrido (izquierda), p. ej. «Casa Teresita · Análisis de ventas». */
  running: string;
  /** Encabezado corrido (derecha), p. ej. el período. */
  runningRight?: string;
  /** Pie izquierdo, p. ej. «Casa Teresita · MESAPAY». */
  footer: string;
  page: (page: number, total: number) => string;
  /** «{title} (continuación)» al repetir una tabla en otra página. */
  continued: (title: string) => string;
  /** Título de un tramo extra cuando una tabla no cabe a lo ancho. */
  moreColumns: (title: string) => string;
};

export type KpiTile = {
  label: string;
  value: string;
  /** Valor atenuado («No aplica»). */
  muted?: boolean;
  /** Sin comparación: undefined. Con comparación pero sin dato: `{ empty }`. */
  delta?:
    | { empty: string }
    | { direction: "up" | "down" | "flat"; tone: "good" | "bad" | "neutral"; text: string; detail?: string };
};

export type ChartPoint = { label: string; value: number; compare?: number | null };

/**
 * Estilo de una fila (reportes contables): `heading` = encabezado de grupo
 * (negrita, sin cifras), `subtotal` (negrita con raya arriba), `total`
 * (negrita sobre banda). `indent` = nivel de la jerarquía (sangría de la
 * primera columna de texto).
 */
export type RowStyle = { emphasis?: "heading" | "subtotal" | "total"; indent?: number };

export type TableSpec = {
  title: string;
  note?: string;
  headers: string[];
  /** Celdas ya formateadas. */
  rows: string[][];
  /** Columnas numéricas: alineadas a la derecha y nunca cortadas. */
  numeric: boolean[];
  /** Estilo por fila (misma longitud que `rows`); sin él, filas comunes con cebra. */
  rowStyles?: (RowStyle | undefined)[];
  /** Cifras negativas en rojo (lectura contable). */
  negativeInRed?: boolean;
  /** Índices originales de columnas numéricas que señalan una discrepancia. */
  redColumns?: number[];
  /** Columna con la sangría de `rowStyles` (por defecto la primera de texto). */
  indentColumn?: number;
  /** Ajusta también las demás columnas de texto (documento, origen, etc.). */
  wrapCells?: boolean;
  /** Texto de celda vacía («—»): un tramo con todo vacío no se imprime. */
  emptyText?: string;
  /** Partición explícita en tramos (cada uno con sus columnas y título). */
  groups?: { cols: number[]; title: string }[];
  /**
   * Columnas prescindibles (cifras sin un solo valor en el período): sólo si
   * la tabla completa NO cabe se quitan antes de partirla en tramos, y
   * `optionalNote` (con sus títulos) se suma a la nota de la tabla.
   */
  optionalColumns?: number[];
  optionalNote?: (headers: string) => string;
};

// ── Texto ─────────────────────────────────────────────────────────────────

export function textWidth(text: string, font: PDFFont, size: number) {
  return font.widthOfTextAtSize(text, size);
}

/** Corta con «…» para que quepa en `max`. */
export function fitText(text: string, font: PDFFont, size: number, max: number): string {
  if (textWidth(text, font, size) <= max) return text;
  let s = text;
  while (s.length > 1 && textWidth(`${s}…`, font, size) > max) s = s.slice(0, -1);
  return `${s.trimEnd()}…`;
}

/** Ajusta por palabras; como mucho `maxLines` (la última se corta con «…»). */
export function wrapText(text: string, font: PDFFont, size: number, max: number, maxLines = Infinity): string[] {
  const lines: string[] = [];
  let line = "";
  const words = text.split(" ").filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    const next = line ? `${line} ${word}` : word;
    if (textWidth(next, font, size) <= max) {
      line = next;
      continue;
    }
    if (line) lines.push(line);
    line = textWidth(word, font, size) <= max ? word : fitText(word, font, size, max);
    if (lines.length === maxLines - 1) {
      line = fitText([line, ...words.slice(i + 1)].join(" "), font, size, max);
      break;
    }
  }
  if (line) lines.push(line);
  return lines.length ? lines.slice(0, maxLines) : [""];
}

/** Marcas «redondas» del eje (0 y 4 intervalos de 1, 2, 2,5 o 5 × 10^n). */
export function niceTicks(max: number): number[] {
  const raw = max / 4;
  const pow = 10 ** Math.floor(Math.log10(Math.max(raw, 1)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= raw) ?? 10 * pow;
  const count = Math.max(1, Math.ceil(max / step));
  return Array.from({ length: count + 1 }, (_, i) => i * step);
}

// ── Documento ─────────────────────────────────────────────────────────────

// Los .woff se leen una vez por proceso, no en cada exportación. Si la
// lectura falla, el siguiente intento vuelve a probar.
let fontCache: Promise<[Buffer, Buffer]> | null = null;
function fontBytes() {
  fontCache ??= Promise.all([
    readFile(path.join(process.cwd(), "public/fonts/noto-sans-latin-400-normal.woff")),
    readFile(path.join(process.cwd(), "public/fonts/noto-sans-latin-600-normal.woff")),
  ]).catch((error) => {
    fontCache = null;
    throw error;
  });
  return fontCache;
}

export class PdfReport {
  readonly pdf: PDFDocument;
  readonly fonts: Fonts;
  readonly labels: ReportLabels;
  page!: PDFPage;
  /** Cursor vertical (de arriba abajo; coordenadas PDF). */
  y = 0;
  /** Geometría de la página (carta vertical u horizontal). */
  readonly pw: number;
  readonly ph: number;
  readonly cw: number;
  private readonly top: number;
  private readonly supported: Set<number>;

  static async create(labels: ReportLabels, meta: { title: string }, options: { landscape?: boolean } = {}) {
    const pdf = await PDFDocument.create();
    pdf.registerFontkit(fontkit);
    const [regularBytes, boldBytes] = await fontBytes();
    const fonts: Fonts = {
      regular: await pdf.embedFont(regularBytes, { subset: true }),
      bold: await pdf.embedFont(boldBytes, { subset: true }),
    };
    const report = new PdfReport(pdf, fonts, labels, options.landscape === true);
    pdf.setTitle(report.clean(meta.title));
    pdf.setAuthor("MESAPAY");
    pdf.setCreator("MESAPAY");
    report.newPage();
    return report;
  }

  private constructor(pdf: PDFDocument, fonts: Fonts, labels: ReportLabels, landscape: boolean) {
    this.pdf = pdf;
    this.fonts = fonts;
    this.labels = labels;
    this.pw = landscape ? PAGE_H : PAGE_W;
    this.ph = landscape ? PAGE_W : PAGE_H;
    this.cw = this.pw - MX * 2;
    this.top = this.ph - 44;
    // Sólo lo que tienen LAS DOS fuentes: cualquier texto puede ir en negrita.
    const bold = new Set(fonts.bold.getCharacterSet());
    this.supported = new Set(fonts.regular.getCharacterSet().filter((cp) => bold.has(cp)));
  }

  /** Quita lo que la fuente no puede dibujar (emoji, controles): nunca un cuadro vacío. */
  clean(value: string): string {
    let out = "";
    // Espacios duros (NBSP de «$ 96,000») se conservan: el importe no se
    // parte. El espacio fino duro (U+202F, que Intl usa en algunos formatos)
    // no está en la fuente: se convierte en NBSP en vez de desaparecer.
    for (const ch of value.replace(/\u202f/g, "\u00a0").replace(/[^\S\u00a0]+/g, " ")) {
      if (this.supported.has(ch.codePointAt(0)!)) out += ch;
      else if (ch === "≈") out += "~";
      else if (ch === "−") out += "-";
    }
    // Lo descartado no deja dos espacios seguidos.
    return out.replace(/ {2,}/g, " ").trim();
  }

  text(value: string, x: number, at: number, size: number, font: PDFFont = this.fonts.regular, color: RGB = colors.ink) {
    const s = this.clean(value);
    if (s) this.page.drawText(s, { x, y: at, size, font, color });
  }

  textRight(value: string, right: number, at: number, size: number, font: PDFFont = this.fonts.regular, color: RGB = colors.ink) {
    const s = this.clean(value);
    if (s) this.page.drawText(s, { x: right - textWidth(s, font, size), y: at, size, font, color });
  }

  rule(at: number, color = colors.rule, thickness = 0.6) {
    this.page.drawLine({ start: { x: MX, y: at }, end: { x: this.pw - MX, y: at }, thickness, color });
  }

  newPage() {
    this.page = this.pdf.addPage([this.pw, this.ph]);
    this.y = this.top;
    if (this.pdf.getPageCount() === 1) return;
    // Encabezado corrido discreto: sólo desde la página 2.
    const { fonts } = this;
    this.text(fitText(this.clean(this.labels.running), fonts.bold, 8, this.cw * 0.6), MX, this.y - 8, 8, fonts.bold, colors.muted);
    if (this.labels.runningRight) {
      this.textRight(fitText(this.clean(this.labels.runningRight), fonts.regular, 8, this.cw * 0.38), this.pw - MX, this.y - 8, 8, fonts.regular, colors.muted);
    }
    this.rule(this.y - 14);
    this.y -= RUNNING_H;
  }

  /** ¿Cabe `h`? Si no, página nueva. Devuelve si saltó. */
  need(h: number) {
    if (this.y - h >= BOTTOM) return false;
    this.newPage();
    return true;
  }

  /** Cabecera de la primera página: antetítulo, título y pares etiqueta/valores. */
  header({ eyebrow, title, meta }: { eyebrow: string; title: string; meta: [string, string[]][] }) {
    const { fonts } = this;
    // Un nombre de comercio larguísimo se corta con «…» al ancho de la página.
    this.text(fitText(this.clean(eyebrow).toUpperCase(), fonts.bold, 9, this.cw), MX, this.y - 10, 9, fonts.bold, colors.accent);
    this.y -= 16;
    for (const line of wrapText(this.clean(title), fonts.bold, 22, this.cw, 3)) {
      this.text(line, MX, this.y - 22, 22, fonts.bold);
      this.y -= 28;
    }
    this.y -= 6;
    // Cada línea comprueba el espacio: con muchos filtros la cabecera sigue
    // en la página siguiente (con el encabezado corrido) sin pisar el pie.
    const labelW = 96;
    for (const [label, values] of meta) {
      const lines = values.flatMap((v) => wrapText(this.clean(v), fonts.regular, 9.5, this.cw - labelW));
      const labelText = fitText(this.clean(label), fonts.bold, 8.5, labelW - 6);
      lines.forEach((line, i) => {
        if (this.need(13) || i === 0) this.text(labelText, MX, this.y - 10, 8.5, fonts.bold, colors.muted);
        this.text(line, MX + labelW, this.y - 10, 9.5, fonts.regular);
        this.y -= 13;
      });
      this.y -= 3;
    }
    this.need(22);
    this.y -= 4;
    this.rule(this.y, colors.rule, 0.8);
    this.y -= 18;
  }

  sectionTitle(label: string, note?: string) {
    this.text(label, MX, this.y - 12, 12.5, this.fonts.bold);
    this.y -= 18;
    if (note) {
      for (const line of wrapText(this.clean(note), this.fonts.regular, 8, this.cw)) {
        this.text(line, MX, this.y - 8, 8, this.fonts.regular, colors.muted);
        this.y -= 11;
      }
    }
    this.y -= 4;
  }

  /** Párrafo atenuado (p. ej. «No hay ventas en el período»). */
  paragraph(value: string, size = 10) {
    for (const line of wrapText(this.clean(value), this.fonts.regular, size, this.cw)) {
      this.need(size + 6);
      this.text(line, MX, this.y - size - 2, size, this.fonts.regular, colors.muted);
      this.y -= size + 5;
    }
    this.y -= 12;
  }

  /** Rejilla de indicadores (3 columnas), con variación dibujada con vectores. */
  kpiGrid(title: string, tiles: KpiTile[], note?: string) {
    const { fonts } = this;
    const cols = 3;
    const gap = 8;
    const tileW = (this.cw - gap * (cols - 1)) / cols;
    const withDelta = tiles.some((tile) => tile.delta);
    const tileH = withDelta ? 54 : 44;
    this.need(22 + (note ? 12 : 0) + tileH + 4);
    this.sectionTitle(title, note);
    for (let r = 0; r < Math.ceil(tiles.length / cols); r++) {
      this.need(tileH + gap);
      for (let c = 0; c < cols; c++) {
        const tile = tiles[r * cols + c];
        if (!tile) continue;
        const x = MX + c * (tileW + gap);
        const top = this.y;
        this.page.drawRectangle({ x, y: top - tileH, width: tileW, height: tileH, color: colors.tile, borderColor: colors.rule, borderWidth: 0.5 });
        this.text(fitText(this.clean(tile.label), fonts.regular, 7.8, tileW - 16), x + 8, top - 13, 7.8, fonts.regular, colors.muted);
        this.text(fitText(this.clean(tile.value), fonts.bold, 13.5, tileW - 16), x + 8, top - 30, 13.5, fonts.bold, tile.muted ? colors.muted : colors.ink);
        const d = tile.delta;
        if (!d) continue;
        const base = top - 45;
        if ("empty" in d) {
          this.text(d.empty, x + 8, base, 8, fonts.regular, colors.muted);
          continue;
        }
        const color = d.tone === "good" ? colors.good : d.tone === "bad" ? colors.bad : colors.muted;
        if (d.direction === "flat") {
          this.page.drawRectangle({ x: x + 8, y: base + 2.2, width: 6, height: 1.2, color: colors.muted });
        } else {
          // Triángulo vectorial (no un glifo): hacia arriba o abajo.
          this.page.drawSvgPath(d.direction === "up" ? "M 0 6 L 7 6 L 3.5 0 Z" : "M 0 0 L 7 0 L 3.5 6 Z", { x: x + 8, y: base + 6.5, color });
        }
        const tx = x + 19;
        this.text(d.text, tx, base, 8.5, fonts.bold, d.direction === "flat" ? colors.muted : color);
        if (d.detail) {
          const pw = textWidth(this.clean(d.text), fonts.bold, 8.5);
          this.text(fitText(this.clean(d.detail), fonts.regular, 7.5, tileW - 24 - pw), tx + pw + 5, base, 7.5, fonts.regular, colors.muted);
        }
      }
      this.y -= tileH + gap;
    }
    this.y -= 8;
  }

  /**
   * Barras (serie actual) con la comparación como línea, eje Y con marcas
   * redondas y etiquetas del eje X que nunca se pisan.
   */
  barChart({ title, points, formatTick, legend }: {
    title: string;
    points: ChartPoint[];
    formatTick: (value: number) => string;
    legend?: { current: string; compare: string };
  }) {
    const { fonts } = this;
    const chartH = 170;
    this.need(22 + chartH + 30);
    this.sectionTitle(title);
    const showCompare = !!legend && points.some((p) => p.compare !== null && p.compare !== undefined);
    if (showCompare) {
      const items: [string, RGB, "bar" | "line"][] = [[legend.current, colors.accent, "bar"], [legend.compare, colors.compare, "line"]];
      let lx = this.pw - MX;
      for (const [label, color, kind] of [...items].reverse()) {
        lx -= textWidth(this.clean(label), fonts.regular, 8);
        this.text(label, lx, this.y + 8, 8, fonts.regular, colors.muted);
        lx -= 14;
        if (kind === "bar") this.page.drawRectangle({ x: lx, y: this.y + 7.5, width: 9, height: 7, color });
        else this.page.drawLine({ start: { x: lx - 1, y: this.y + 11 }, end: { x: lx + 10, y: this.y + 11 }, thickness: 1.6, color });
        lx -= 14;
      }
    }
    const max = Math.max(1, ...points.map((p) => Math.max(p.value, p.compare ?? 0)));
    const ticks = niceTicks(max);
    const top = ticks[ticks.length - 1]!;
    const tickLabels = ticks.map((v) => this.clean(formatTick(v)));
    const axisW = Math.max(...tickLabels.map((l) => textWidth(l, fonts.regular, 7))) + 8;
    const plotX = MX + axisW;
    const plotW = this.cw - axisW;
    const plotTop = this.y - 4;
    const plotBottom = plotTop - chartH + 20;
    const plotH = plotTop - plotBottom;
    const yOf = (v: number) => plotBottom + (v / top) * plotH;
    ticks.forEach((v, i) => {
      const ty = yOf(v);
      this.page.drawLine({ start: { x: plotX, y: ty }, end: { x: plotX + plotW, y: ty }, thickness: i === 0 ? 0.8 : 0.4, color: i === 0 ? colors.muted : colors.rule });
      this.textRight(tickLabels[i]!, plotX - 5, ty - 2.5, 7, fonts.regular, colors.muted);
    });
    const n = points.length;
    const slot = plotW / Math.max(n, 1);
    const barW = Math.max(1.5, Math.min(26, slot * (showCompare ? 0.6 : 0.7)));
    points.forEach((p, i) => {
      if (p.value <= 0) return;
      const cx = plotX + slot * (i + 0.5);
      this.page.drawRectangle({ x: cx - barW / 2, y: plotBottom, width: barW, height: Math.max(0.6, yOf(p.value) - plotBottom), color: colors.accent });
    });
    if (showCompare) {
      let prev: { x: number; y: number } | null = null;
      points.forEach((p, i) => {
        if (p.compare === null || p.compare === undefined) { prev = null; return; }
        const pt = { x: plotX + slot * (i + 0.5), y: yOf(p.compare) };
        if (prev) this.page.drawLine({ start: prev, end: pt, thickness: 1.4, color: colors.compare });
        if (n <= 40) this.page.drawCircle({ x: pt.x, y: pt.y, size: 1.6, color: colors.compare });
        prev = pt;
      });
    }
    // Etiquetas del eje X: tantas como quepan sin pisarse; la última siempre,
    // quitando la anterior si se le acerca demasiado.
    const labels = points.map((p) => this.clean(p.label));
    const labelW = Math.max(0, ...labels.map((l) => textWidth(l, fonts.regular, 7))) + 8;
    const every = Math.max(1, Math.ceil(labelW / slot));
    const shown = points.map((_, i) => i).filter((i) => i % every === 0);
    if (n && shown[shown.length - 1] !== n - 1) shown.push(n - 1);
    const keep: { i: number; cx: number; lx: number; lw: number }[] = [];
    for (const i of shown) {
      const cx = plotX + slot * (i + 0.5);
      const lw = textWidth(labels[i]!, fonts.regular, 7);
      const item = { i, cx, lx: Math.min(Math.max(cx - lw / 2, plotX), plotX + plotW - lw), lw };
      while (i === n - 1 && keep.length && keep[keep.length - 1]!.lx + keep[keep.length - 1]!.lw + 6 > item.lx) keep.pop();
      const last = keep[keep.length - 1];
      if (!last || last.lx + last.lw + 6 <= item.lx) keep.push(item);
    }
    for (const { i, cx, lx } of keep) {
      this.page.drawLine({ start: { x: cx, y: plotBottom }, end: { x: cx, y: plotBottom - 3 }, thickness: 0.5, color: colors.muted });
      this.text(labels[i]!, lx, plotBottom - 12, 7, fonts.regular, colors.muted);
    }
    this.y = plotBottom - 30;
  }

  // ── Tablas ─────────────────────────────────────────────────────────────

  /**
   * Anchos para un tamaño de letra: las cifras conservan su ancho natural
   * (nunca se cortan); el texto se estrecha hasta un mínimo y se ajusta en
   * varias líneas. null si ni así cabe.
   */
  private layoutFor(headers: string[], cells: string[][], numeric: boolean[], fs: number): { fs: number; widths: number[] } | null {
    const { fonts } = this;
    const hfs = fs - 0.4;
    const word = headers.map((h) => Math.max(0, ...h.split(" ").map((w) => textWidth(w, fonts.bold, hfs))));
    const content = headers.map((_, i) => Math.max(0, ...cells.map((r) => textWidth(r[i] ?? "", fonts.regular, fs))));
    const natural = headers.map((h, i) => numeric[i]
      ? Math.max(word[i]!, content[i]!) + PAD * 2 + 1
      : Math.max(word[i]!, Math.min(content[i]!, 210), Math.min(textWidth(h, fonts.bold, hfs), 70)) + PAD * 2 + 1);
    const minimum = headers.map((_, i) => numeric[i] ? natural[i]! : Math.min(natural[i]!, Math.max(word[i]!, 54) + PAD * 2 + 1));
    if (minimum.reduce((a, b) => a + b, 0) > this.cw) return null;
    let widths = [...natural];
    const total = widths.reduce((a, b) => a + b, 0);
    if (total > this.cw) {
      const slack = widths.reduce((sum, w, i) => sum + (w - minimum[i]!), 0);
      widths = widths.map((w, i) => w - ((w - minimum[i]!) / slack) * (total - this.cw));
    } else if (total < this.cw) {
      const flex = numeric.some((n) => !n) ? numeric.map((n) => !n) : numeric.map(() => true);
      const flexSum = widths.reduce((sum, w, i) => sum + (flex[i] ? w : 0), 0);
      widths = widths.map((w, i) => (flex[i] ? w + ((this.cw - total) * w) / flexSum : w));
    }
    return { fs, widths };
  }

  table(spec: TableSpec) {
    const headers = spec.headers.map((h) => this.clean(h));
    const cells = spec.rows.map((row) => row.map((c) => this.clean(c)));
    const empty = spec.emptyText === undefined ? null : this.clean(spec.emptyText);
    const best = (cols: number[]) => {
      const h = cols.map((i) => headers[i]!);
      const c = cells.map((r) => cols.map((i) => r[i] ?? ""));
      const n = cols.map((i) => spec.numeric[i]!);
      for (let fs = headers.length > 9 ? 7.4 : 8.2; fs >= MIN_FS - 0.01; fs -= 0.4) {
        const layout = this.layoutFor(h, c, n, fs);
        if (layout) return layout;
      }
      return null;
    };
    const chunks: number[][] = [];
    const titles: string[] = [];
    let allCols = headers.map((_, i) => i);
    let note = spec.note;
    // Sin caber completa: primero fuera las columnas prescindibles (y se dice).
    const optional = (spec.optionalColumns ?? []).filter((i) => i > 0 && i < headers.length);
    if (!spec.groups && optional.length && optional.length < headers.length - 1 && !best(allCols)) {
      allCols = allCols.filter((i) => !optional.includes(i));
      const dropped = optional.map((i) => headers[i]!).join(", ");
      note = [note, spec.optionalNote?.(dropped)].filter(Boolean).join(" · ") || undefined;
    }
    if (spec.groups) {
      for (const g of spec.groups) {
        // Un tramo sin un solo dato propio (todo vacío) no se imprime. Propias
        // son las columnas que no salieron ya en un tramo anterior.
        const own = g.cols.filter((i) => !chunks.some((c) => c.includes(i)));
        if (empty !== null && own.length && cells.every((r) => own.every((i) => !r[i] || r[i] === empty))) continue;
        chunks.push(g.cols);
        titles.push(g.title);
      }
    } else if (best(allCols)) chunks.push(allCols);
    else {
      // Ni con la letra mínima caben: tramos que repiten la primera columna.
      let chunk = [0];
      for (const i of allCols.slice(1)) {
        if (best([...chunk, i]) || chunk.length === 1) chunk.push(i);
        else { chunks.push(chunk); chunk = [0, i]; }
      }
      chunks.push(chunk);
    }
    chunks.forEach((cols, part) => {
      const layout = best(cols) ?? { fs: MIN_FS, widths: cols.map(() => this.cw / cols.length) };
      this.drawChunk({
        title: this.clean(titles[part] ?? (part === 0 ? spec.title : this.labels.moreColumns(spec.title))),
        headers: cols.map((i) => headers[i]!),
        cells: cells.map((r) => cols.map((i) => r[i] ?? "")),
        numeric: cols.map((i) => spec.numeric[i]!),
        layout,
        note: part === 0 ? note : undefined,
        styles: spec.rowStyles,
        negativeInRed: spec.negativeInRed === true,
        redColumns: spec.redColumns?.map((index) => cols.indexOf(index)),
        wrapCells: spec.wrapCells,
        indentColumn: spec.indentColumn === undefined ? undefined : cols.indexOf(spec.indentColumn),
      });
    });
  }

  private drawChunk({ title, headers, cells, numeric, layout, note, styles, negativeInRed, redColumns, indentColumn, wrapCells }: {
    title: string; headers: string[]; cells: string[][]; numeric: boolean[];
    layout: { fs: number; widths: number[] }; note?: string;
    styles?: (RowStyle | undefined)[]; negativeInRed?: boolean; redColumns?: number[]; indentColumn?: number; wrapCells?: boolean;
  }) {
    const { fonts } = this;
    const { fs, widths } = layout;
    const hfs = fs - 0.4;
    const lh = fs + 3;
    // La columna que se ajusta en varias líneas y lleva la sangría: la pedida
    // (si está en este tramo) o la primera de texto.
    const firstText = indentColumn !== undefined && indentColumn >= 0 ? indentColumn : numeric.findIndex((n) => !n);
    const headerLines = headers.map((h, i) => wrapText(h, fonts.bold, hfs, widths[i]! - PAD * 2, 3));
    const headerH = Math.max(...headerLines.map((l) => l.length)) * (hfs + 2.5) + 8;
    // Sangría de la jerarquía (primera columna de texto), con tope para que
    // un nivel muy hondo no se coma la columna.
    const indentOf = (ri: number) => Math.min(6, styles?.[ri]?.indent ?? 0) * 9;
    const fontOf = (ri: number) => (styles?.[ri]?.emphasis ? fonts.bold : fonts.regular);
    const rowLines = cells.map((r, ri) => r.map((value, i) => {
      const width = widths[i]! - PAD * 2 - (i === firstText ? indentOf(ri) : 0);
      const font = fontOf(ri);
      if (wrapCells && !numeric[i]) {
        // Un consecutivo o un nombre largo sin espacios también debe
        // poder continuar en el siguiente renglón, sin perder caracteres.
        const words = value.split(" ").map((word) => {
          if (textWidth(word, font, fs) <= width) return word;
          const parts: string[] = [];
          let part = "";
          for (const ch of word) {
            if (part && textWidth(part + ch, font, fs) > width) {
              parts.push(part);
              part = "";
            }
            part += ch;
          }
          return [...parts, part].join(" ");
        });
        return wrapText(words.join(" "), font, fs, width, 24);
      }
      return i === firstText ? wrapText(value, font, fs, width, 3) : [fitText(value, font, fs, width)];
    }));
    const rowH = (ri: number) => Math.max(...rowLines[ri]!.map((l) => l.length)) * lh + 5;
    const isNegative = (v: string) => /^[-−(]/.test(v.trim());

    const drawHeader = () => {
      this.page.drawRectangle({ x: MX, y: this.y - headerH, width: this.cw, height: headerH, color: colors.band });
      let x = MX;
      headerLines.forEach((lines, i) => {
        const w = widths[i]!;
        const block = lines.length * (hfs + 2.5);
        lines.forEach((line, li) => {
          const ly = this.y - (headerH - block) / 2 - (li + 1) * (hfs + 2.5) + 2;
          if (numeric[i]) this.textRight(line, x + w - PAD, ly, hfs, fonts.bold);
          else this.text(line, x + PAD, ly, hfs, fonts.bold);
        });
        x += w;
      });
      this.y -= headerH;
    };

    // Título + encabezado + (hasta) dos filas juntos: nunca un título
    // huérfano. Una tabla corta va entera a la página siguiente.
    const allRows = cells.reduce((s, _, i) => s + rowH(i), 0);
    const firstRows = allRows <= 240 ? allRows : cells.slice(0, 2).reduce((s, _, i) => s + rowH(i), 0);
    this.need(22 + (note ? 12 : 0) + headerH + firstRows);
    this.sectionTitle(title, note);
    drawHeader();
    cells.forEach((_, ri) => {
      const h = rowH(ri);
      if (this.y - h < BOTTOM) {
        this.newPage();
        this.text(this.labels.continued(title), MX, this.y - 10, 9, fonts.bold, colors.muted);
        this.y -= 16;
        drawHeader();
      }
      const emphasis = styles?.[ri]?.emphasis;
      if (emphasis === "total") {
        this.page.drawRectangle({ x: MX, y: this.y - h, width: this.cw, height: h, color: colors.band });
        this.page.drawLine({ start: { x: MX, y: this.y }, end: { x: MX + this.cw, y: this.y }, thickness: 0.9, color: colors.ink });
      } else if (emphasis === "subtotal") {
        this.page.drawLine({ start: { x: MX, y: this.y }, end: { x: MX + this.cw, y: this.y }, thickness: 0.6, color: colors.muted });
      } else if (emphasis === "heading") {
        this.page.drawRectangle({ x: MX, y: this.y - h, width: this.cw, height: h, color: colors.tile });
      } else if (ri % 2 === 1) {
        this.page.drawRectangle({ x: MX, y: this.y - h, width: this.cw, height: h, color: colors.zebra });
      }
      const font = fontOf(ri);
      let x = MX;
      rowLines[ri]!.forEach((lines, i) => {
        const w = widths[i]!;
        const indent = i === firstText ? indentOf(ri) : 0;
        lines.forEach((line, li) => {
          const ly = this.y - 3 - (li + 1) * lh + 2.5;
          if (numeric[i]) {
            const color = redColumns?.includes(i) || (negativeInRed && isNegative(line)) ? colors.bad : colors.ink;
            this.textRight(line, x + w - PAD, ly, fs, font, color);
          } else this.text(line, x + PAD + indent, ly, fs, font);
        });
        x += w;
      });
      this.y -= h;
    });
    this.page.drawLine({ start: { x: MX, y: this.y }, end: { x: this.pw - MX, y: this.y }, thickness: 0.6, color: colors.rule });
    this.y -= 18;
  }

  /** Pie en todas las páginas y bytes del documento. */
  async finish(): Promise<Uint8Array> {
    const { fonts } = this;
    const pages = this.pdf.getPages();
    pages.forEach((p, i) => {
      p.drawLine({ start: { x: MX, y: FOOTER_Y + 12 }, end: { x: this.pw - MX, y: FOOTER_Y + 12 }, thickness: 0.5, color: colors.rule });
      const brand = fitText(this.clean(this.labels.footer), fonts.regular, 7.5, this.cw * 0.7);
      p.drawText(brand, { x: MX, y: FOOTER_Y, size: 7.5, font: fonts.regular, color: colors.muted });
      const label = this.clean(this.labels.page(i + 1, pages.length));
      p.drawText(label, { x: this.pw - MX - textWidth(label, fonts.regular, 7.5), y: FOOTER_Y, size: 7.5, font: fonts.regular, color: colors.muted });
    });
    return this.pdf.save();
  }
}
