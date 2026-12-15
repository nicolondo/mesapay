import { readFile } from "node:fs/promises";
import path from "node:path";
import { PDFDocument, rgb, type PDFPage, type PDFFont } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { formatDate, formatMoney, formatNumber, formatPercent } from "@/lib/format";
import type { Locale } from "@/i18n/config";
import { variation } from "./compare";
import {
  EXPORT_PDF_MAX_ROWS_PER_SECTION,
  type ExportCell,
  type ExportContext,
  type ExportSection,
  buildAppliedFiltersText,
} from "./export";
import { periodLabel } from "./dimLabels";
import { buildTrend } from "./trend";
import { fmtDelta, fmtMinutes, fmtRange } from "./labels";
import type { KpiKey } from "./metrics";
import type { SalesAnalysis } from "./types";

function kpiLabelKey(key: KpiKey): string {
  const map: Partial<Record<KpiKey, string>> = {
    netCents: "kpi.net",
    grossCents: "kpi.gross",
    taxCents: "kpi.tax",
    tipCents: "kpi.tips",
    discountsAndCompsCents: "kpi.discountsComps",
    returnsCents: "kpi.returns",
    orders: "kpi.orders",
    diners: "kpi.diners",
    avgTicketCents: "kpi.avgTicket",
    avgPerDinerCents: "kpi.avgPerDiner",
    unitsPerOrder: "kpi.unitsPerOrder",
    medianTableMinutes: "kpi.tableTime",
  };
  return map[key] ?? "kpi.net";
}

const LETTER: [number, number] = [612, 792];
const MARGIN = 48;
const FOOTER_H = 40;
const BOTTOM = MARGIN + FOOTER_H;
const CONTENT_W = LETTER[0] - MARGIN * 2;
const ROW_H = 15;
const HDR_H = 17;

const ink = rgb(0.12, 0.13, 0.14);
const grey = rgb(0.42, 0.44, 0.46);
const lineCol = rgb(0.86, 0.87, 0.88);
const zebra = rgb(0.97, 0.975, 0.98);
const accent = rgb(0.18, 0.42, 0.72);

type Fonts = { regular: PDFFont; bold: PDFFont };

function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const fits = (value: string) => font.widthOfTextAtSize(value, size) <= width;
  const output: string[] = [];
  for (const paragraph of text.replace(/[\r\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").split("\n")) {
    let line = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      if (line && fits(`${line} ${word}`)) {
        line += ` ${word}`;
        continue;
      }
      if (line) {
        output.push(line);
        line = "";
      }
      if (fits(word)) {
        line = word;
        continue;
      }
      for (const char of word) {
        if (!fits(line + char)) {
          output.push(line);
          line = "";
        }
        line += char;
      }
    }
    output.push(line);
  }
  return output.filter((l, i, a) => l.length > 0 || (i < a.length - 1));
}

function truncate(text: string, font: PDFFont, size: number, width: number): string {
  if (font.widthOfTextAtSize(text, size) <= width) return text;
  let s = text;
  while (s.length > 1 && font.widthOfTextAtSize(`${s}…`, size) > width) s = s.slice(0, -1);
  return `${s}…`;
}

function formatCell(c: ExportCell, currency: string, locale: Locale, t: ExportContext["t"]): string {
  switch (c.kind) {
    case "money":
      return c.cents === null ? t("emptyDash") : formatMoney(c.cents, { currency, locale });
    case "int":
      return c.value === null ? t("emptyDash") : formatNumber(c.value, { locale });
    case "dec":
      return c.value === null ? t("emptyDash") : formatNumber(c.value, { locale, minimumFractionDigits: 2, maximumFractionDigits: 2 });
    case "pct":
      return c.value === null ? t("emptyDash") : formatPercent(c.value, { locale });
    case "text":
      return c.value === null ? t("emptyDash") : c.value;
  }
}

function isNumericCell(c: ExportCell | undefined): boolean {
  return c !== undefined && c.kind !== "text";
}

const KPI_KEYS: { key: KpiKey; money?: boolean; minutes?: boolean }[] = [
  { key: "netCents", money: true },
  { key: "grossCents", money: true },
  { key: "taxCents", money: true },
  { key: "tipCents", money: true },
  { key: "discountsAndCompsCents", money: true },
  { key: "returnsCents", money: true },
  { key: "orders" },
  { key: "diners" },
  { key: "avgTicketCents", money: true },
  { key: "avgPerDinerCents", money: true },
  { key: "unitsPerOrder" },
  { key: "medianTableMinutes", minutes: true },
];

export async function renderSalesAnalysisPdf(
  analysis: SalesAnalysis,
  sections: ExportSection[],
  ctx: ExportContext & { currency: string; generatedAt?: Date },
): Promise<Uint8Array> {
  const { t, locale, currency, restaurantName } = ctx;
  const generatedAt = ctx.generatedAt ?? new Date();
  const hasCompare = analysis.compareKpis !== null;
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const [regularBytes, boldBytes] = await Promise.all([
    readFile(path.join(process.cwd(), "public/fonts/noto-sans-latin-400-normal.woff")),
    readFile(path.join(process.cwd(), "public/fonts/noto-sans-latin-600-normal.woff")),
  ]);
  const fonts: Fonts = {
    regular: await pdf.embedFont(regularBytes, { subset: true }),
    bold: await pdf.embedFont(boldBytes, { subset: true }),
  };

  let page!: PDFPage;
  let y = 0;
  const newPage = () => {
    page = pdf.addPage(LETTER);
    page.drawText(restaurantName, { x: MARGIN, y: LETTER[1] - MARGIN, size: 9, font: fonts.regular, color: grey });
    page.drawText(t("title"), { x: MARGIN, y: LETTER[1] - MARGIN - 12, size: 9, font: fonts.bold, color: ink });
    y = LETTER[1] - MARGIN - 28;
  };

  const ensureSpace = (need: number) => {
    if (y - need < BOTTOM) newPage();
  };

  const drawLines = (text: string, size: number, font: PDFFont, color: typeof ink, gap = 4) => {
    for (const line of wrap(text, font, size, CONTENT_W)) {
      ensureSpace(size + 4);
      page.drawText(line, { x: MARGIN, y, size, font, color });
      y -= size + gap;
    }
  };

  newPage();
  drawLines(restaurantName, 14, fonts.bold, ink, 2);
  drawLines(t("title"), 20, fonts.bold, ink, 6);
  drawLines(
    `${periodLabel(analysis.filters, t, locale)} · ${fmtRange(analysis.range, locale)}`,
    10,
    fonts.regular,
    ink,
    2,
  );
  if (analysis.compareRange) {
    drawLines(`${t("compareLabel")}: ${fmtRange(analysis.compareRange, locale)}`, 9, fonts.regular, grey, 2);
  }
  drawLines(
    t("export.pdfGenerated", { at: formatDate(generatedAt, { locale, timeZone: "America/Bogota" }) }),
    9,
    fonts.regular,
    grey,
    6,
  );
  drawLines(t("export.appliedFiltersTitle"), 10, fonts.bold, ink, 2);
  drawLines(buildAppliedFiltersText(analysis, ctx), 9, fonts.regular, ink, 8);
  page.drawLine({ start: { x: MARGIN, y: y + 4 }, end: { x: LETTER[0] - MARGIN, y: y + 4 }, thickness: 0.5, color: lineCol });
  y -= 10;

  ensureSpace(80);
  drawLines(t("export.kpiSection"), 12, fonts.bold, ink, 6);
  const cols = 3;
  const colW = CONTENT_W / cols;
  const boxH = 42;
  let kpiCol = 0;
  let rowTop = y;
  for (const spec of KPI_KEYS) {
    if (kpiCol === 0) {
      ensureSpace(boxH + 8);
      rowTop = y;
    }
    const x = MARGIN + kpiCol * colW;
    const cur = analysis.kpis[spec.key] as number | null;
    const prev = analysis.compareKpis ? (analysis.compareKpis[spec.key] as number | null) : null;
    let value = t("notApplicable");
    if (cur !== null) {
      if (spec.money) value = formatMoney(cur, { currency, locale });
      else if (spec.minutes) value = fmtMinutes(cur, { h: t("unitHours"), min: t("unitMinutes") });
      else if (spec.key === "unitsPerOrder") {
        value = formatNumber(cur, { locale, minimumFractionDigits: 2, maximumFractionDigits: 2 });
      } else value = formatNumber(cur, { locale });
    }
    page.drawRectangle({ x: x + 2, y: rowTop - boxH, width: colW - 4, height: boxH, color: zebra, borderColor: lineCol, borderWidth: 0.4 });
    page.drawText(t(kpiLabelKey(spec.key)), {
      x: x + 8,
      y: rowTop - 14,
      size: 7,
      font: fonts.regular,
      color: grey,
    });
    page.drawText(truncate(value, fonts.bold, 11, colW - 16), { x: x + 8, y: rowTop - 28, size: 11, font: fonts.bold, color: ink });
    if (hasCompare && cur !== null && prev !== null) {
      const d = variation(cur, prev);
      if (d !== null) {
        page.drawText(fmtDelta(d, locale), { x: x + 8, y: rowTop - 38, size: 8, font: fonts.regular, color: grey });
      }
    }
    kpiCol += 1;
    if (kpiCol >= cols) {
      kpiCol = 0;
      y = rowTop - boxH - 8;
    }
  }
  if (kpiCol !== 0) y = rowTop - boxH - 8;

  const trendPts = buildTrend({
    rows: analysis.current.trend,
    range: analysis.range,
    compareRows: analysis.compare?.trend ?? null,
    compareRange: analysis.compareRange,
    granularity: analysis.granularity,
    cutoffHour: analysis.cutoffHour,
  }).filter((p) => p.netCents > 0 || (p.compareNetCents ?? 0) > 0);
  if (trendPts.length >= 2) {
    const chartH = 100;
    ensureSpace(chartH + 28);
    drawLines(t("export.trendChart"), 11, fonts.bold, ink, 4);
    const chartY = y - chartH;
    const chartX = MARGIN;
    const chartW = CONTENT_W;
    page.drawRectangle({ x: chartX, y: chartY, width: chartW, height: chartH, borderColor: lineCol, borderWidth: 0.5 });
    const max = Math.max(...trendPts.map((p) => Math.max(p.netCents, p.compareNetCents ?? 0)), 1);
    const step = chartW / Math.max(trendPts.length - 1, 1);
    let prevX: number | null = null;
    let prevY: number | null = null;
    trendPts.forEach((p, i) => {
      const px = chartX + i * step;
      const py = chartY + (p.netCents / max) * (chartH - 12) + 6;
      if (prevX !== null && prevY !== null) {
        page.drawLine({ start: { x: prevX, y: prevY }, end: { x: px, y: py }, thickness: 1.2, color: accent });
      }
      prevX = px;
      prevY = py;
    });
    y = chartY - 14;
  }

  const colWidths = (headers: string[], sample: ExportCell[][]) => {
    const n = headers.length;
    const widths = headers.map((h, i) => {
      const numeric = sample.some((row) => isNumericCell(row[i]));
      return numeric ? 62 : Math.max(72, Math.min(160, h.length * 5 + 40));
    });
    const total = widths.reduce((a, b) => a + b, 0);
    return widths.map((w) => (w / total) * CONTENT_W);
  };

  const drawTable = (section: ExportSection) => {
    const rows = section.rows.slice(0, EXPORT_PDF_MAX_ROWS_PER_SECTION);
    const truncated = section.rows.length > rows.length;
    const widths = colWidths(section.headers, rows);
    const tableMin = HDR_H + ROW_H + 24;
    ensureSpace(tableMin);
    drawLines(section.title, 12, fonts.bold, ink, 4);

    const drawHeader = () => {
      ensureSpace(HDR_H + ROW_H);
      let x = MARGIN;
      section.headers.forEach((h, i) => {
        const w = widths[i]!;
        page.drawRectangle({ x, y: y - HDR_H + 3, width: w, height: HDR_H, color: rgb(0.93, 0.94, 0.95) });
        const label = truncate(h, fonts.bold, 8, w - 6);
        const tw = fonts.bold.widthOfTextAtSize(label, 8);
        page.drawText(label, {
          x: x + w - tw - 3,
          size: 8,
          font: fonts.bold,
          color: ink,
        });
        x += w;
      });
      y -= HDR_H;
    };

    drawHeader();
    rows.forEach((row, ri) => {
      ensureSpace(ROW_H + 2);
      if (y - ROW_H < BOTTOM) {
        newPage();
        drawLines(section.title, 10, fonts.bold, ink, 2);
        drawHeader();
      }
      let x = MARGIN;
      const bg = ri % 2 === 1;
      if (bg) page.drawRectangle({ x: MARGIN, y: y - ROW_H + 2, width: CONTENT_W, height: ROW_H, color: zebra });
      row.forEach((cell, i) => {
        const w = widths[i]!;
        const text = truncate(formatCell(cell, currency, locale, t), fonts.regular, 8, w - 6);
        const tw = fonts.regular.widthOfTextAtSize(text, 8);
        const alignRight = isNumericCell(cell);
        page.drawText(text, {
          x: alignRight ? x + w - tw - 3 : x + 3,
          y: y - 11,
          size: 8,
          font: fonts.regular,
          color: ink,
        });
        x += w;
      });
      y -= ROW_H;
    });
    if (truncated) {
      drawLines(t("export.rowLimitNote", { count: EXPORT_PDF_MAX_ROWS_PER_SECTION }), 8, fonts.regular, grey, 6);
    }
    y -= 8;
  };

  for (const section of sections) {
    if (section.key === "summary") continue;
    if (section.rows.length === 0) continue;
    drawTable(section);
  }

  if (analysis.kpis.orders === 0) {
    drawLines(t("emptyPeriod"), 10, fonts.regular, grey, 4);
  }

  const pages = pdf.getPages();
  pages.forEach((p, i) => {
    const footerY = MARGIN - 8;
    p.drawLine({ start: { x: MARGIN, y: footerY + 14 }, end: { x: LETTER[0] - MARGIN, y: footerY + 14 }, thickness: 0.4, color: lineCol });
    p.drawText(t("export.pdfBrandFooter", { name: restaurantName }), { x: MARGIN, y: footerY, size: 8, font: fonts.regular, color: grey });
    const pageLabel = t("export.pdfPage", { page: i + 1, total: pages.length });
    const pw = fonts.regular.widthOfTextAtSize(pageLabel, 8);
    p.drawText(pageLabel, { x: LETTER[0] - MARGIN - pw, y: footerY, size: 8, font: fonts.regular, color: grey });
  });

  return pdf.save();
}