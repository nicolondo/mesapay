// Contexto y conversiones comunes a los dos formatos — PURO (sin red ni BD).
import type { Locale } from "@/i18n/config";
import { formatDate, formatMoney, formatNumber, formatPercent, localeTag } from "@/lib/format";
import type { ExportCell } from "./reportDoc";

/** Textos fijos de los archivos, ya traducidos (namespace `accountingExport`). */
export type ExportLabels = {
  /** «NIT» (o el nombre del documento fiscal del idioma). */
  taxIdLabel: string;
  period: string;
  filters: string;
  generated: string;
  /** Sección sin filas. */
  noRows: string;
  page: (page: number, total: number) => string;
  continued: (title: string) => string;
  moreColumns: (title: string) => string;
  /** Nota del PDF con las columnas de cifras omitidas por no tener valores. */
  omittedColumns: (columns: string) => string;
  /** Pie: «Casa Teresita · MESAPAY». */
  footer: string;
  emptyDash: string;
};

export type RenderContext = {
  restaurantName: string;
  /** NIT del comercio (o de su razón social), si lo tiene. */
  taxId: string | null;
  /** Moneda del país del comercio (no del idioma). */
  currency: string;
  locale: Locale;
  timeZone: string;
  generatedAt: Date;
  labels: ExportLabels;
};

/** Caracteres que rompen el XML del xlsx o que la hoja podría interpretar. */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

export function cleanText(value: string): string {
  return value.replace(CONTROL, "");
}

/** `YYYY-MM-DD` o ISO completa → fecha civil (medianoche UTC de ese día). */
export function civilDate(iso: string): Date | null {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : null;
  if (day) {
    const [y, m, d] = day.split("-").map(Number) as [number, number, number];
    return new Date(Date.UTC(y, m - 1, d));
  }
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  const at = new Date(t);
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
}

/** Celda → texto, con `@/lib/format` (PDF y anchos del Excel). */
export function formatCell(cell: ExportCell, ctx: Pick<RenderContext, "currency" | "locale" | "labels">): string {
  const dash = ctx.labels.emptyDash;
  switch (cell.k) {
    case "text":
      return cell.v === null || cell.v === "" ? "" : cleanText(cell.v);
    case "money":
      return cell.cents === null ? dash : formatMoney(cell.cents, { currency: ctx.currency, locale: ctx.locale, fractionDigits: cell.showCents ? 2 : undefined });
    case "int":
      return cell.v === null ? dash : formatNumber(cell.v, { locale: ctx.locale });
    case "dec":
      return cell.v === null ? dash : formatNumber(cell.v, { locale: ctx.locale, minimumFractionDigits: 2, maximumFractionDigits: 2 });
    case "pct":
      return cell.v === null ? dash : (cell.approximate ? "≈ " : "") + formatPercent(cell.v, {
        locale: ctx.locale, ...(cell.precise && { minimumFractionDigits: 2, maximumFractionDigits: 4 }),
      });
    case "date": {
      const d = cell.iso ? civilDate(cell.iso) : null;
      return d
        ? formatDate(d, { locale: ctx.locale, timeZone: "UTC", dateStyle: undefined, timeStyle: undefined, day: "2-digit", month: "2-digit", year: "numeric" })
        : dash;
    }
  }
}

/** Fecha y hora de generación en la zona del comercio. */
export function formatGeneratedAt(ctx: Pick<RenderContext, "generatedAt" | "locale" | "timeZone">): string {
  return formatDate(ctx.generatedAt, { locale: ctx.locale, timeZone: ctx.timeZone, dateStyle: "medium", timeStyle: "short" });
}

/** Símbolo corto de la moneda en el idioma («$», «R$»). */
export function currencySymbol(currency: string, locale: Locale): string {
  try {
    const part = new Intl.NumberFormat(localeTag(locale), { style: "currency", currency, currencyDisplay: "narrowSymbol" })
      .formatToParts(1)
      .find((p) => p.type === "currency");
    return part?.value ?? currency;
  } catch {
    return currency;
  }
}
