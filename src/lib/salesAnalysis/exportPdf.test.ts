import { describe, expect, it } from "vitest";
import { PDFDocument } from "pdf-lib";
import { createTranslator } from "next-intl";
import { extractText, getDocumentProxy } from "unpdf";
import es from "../../../messages/es.json";
import type { Tr } from "./dimLabels";
import { buildExportSections } from "./export";
import { appliedFilterLines, renderSalesAnalysisPdf } from "./exportPdf";
import { niceTicks } from "@/lib/pdf/report";
import { formatMoney } from "@/lib/format";
import { parseSalesFilters } from "./filters";
import { deriveKpis, EMPTY_TOTALS } from "./metrics";
import type { SalesAnalysis } from "./types";

const translate = createTranslator({ locale: "es", messages: es.salesAnalysis }) as Tr;
const ctx = { t: translate, locale: "es" as const, counterMode: false, restaurantName: "Café Niño" };

function analysis(patch: Partial<SalesAnalysis> = {}): SalesAnalysis {
  const totals = {
    ...EMPTY_TOTALS,
    orders: 2,
    diners: 5,
    units: 3,
    grossCents: 10_000_000,
    discountCents: 400_000,
    taxCents: 0,
    netCents: 9_600_000,
    tipCents: 600_000,
    compsCents: 900_000,
    accountNetCents: 9_600_000,
    accountUnits: 3,
  };
  const prevTotals = { ...totals, orders: 1, netCents: 8_000_000, accountNetCents: 8_000_000 };
  const period = (range: { from: string; to: string }, net: number) => ({
    range,
    totals: { ...totals, netCents: net },
    returns: null,
    duration: { medianMinutes: 45, measured: 10, eligible: 10 },
    trend: Array.from({ length: 7 }, (_, i) => ({
      bucket: `2026-10-${10 + i}`,
      netCents: net / 7 + i * 100_000,
      orders: 1,
      diners: 2,
      accountNetCents: net / 7,
    })),
    products: Array.from({ length: 3 }, (_, i) => ({
      key: `m${i}`,
      menuItemId: `m${i}`,
      name: i === 0 ? "Café especial" : `Plato ${i}`,
      categoryId: "c1",
      units: 2,
      netCents: 2_000_000,
      grossCents: 2_100_000,
      orders: 1,
    })),
    categories: [{ categoryId: "c1", label: "Bebidas", parentLabel: null, units: 2, netCents: 6_000_000, orders: 2 }],
    waiters: [{ waiterId: "w1", name: "Ana", netCents: net, orders: 2, accountNetCents: net, diners: 5, tipCents: 600_000, commissionCents: 24_000 }],
    methods: [{ method: "cash" as const, amountCents: 10_200_000, tipCents: 600_000, payments: 3, orders: 2 }],
    channels: [{ channel: "salon" as const, netCents: net, orders: 2, diners: 5, accountNetCents: net }],
  });
  return {
    filters: parseSalesFilters(new URLSearchParams("periodo=30d")),
    today: "2026-10-31",
    cutoffHour: 5,
    counterMode: false,
    itemFilter: false,
    range: { from: "2026-10-01", to: "2026-10-31" },
    compareRange: { from: "2026-09-01", to: "2026-09-30" },
    granularity: "dia",
    current: period({ from: "2026-10-01", to: "2026-10-31" }, 9_600_000),
    compare: period({ from: "2026-09-01", to: "2026-09-30" }, 8_000_000),
    kpis: deriveKpis(totals, null, null),
    compareKpis: deriveKpis(prevTotals, null, null),
    heat: [{ dow: 3, hour: 20, netCents: 9_600_000, orders: 2 }],
    tables: [{ tableId: "t1", number: 4, label: null, netCents: 9_600_000, orders: 2, diners: 5, accountNetCents: 9_600_000 }],
    modifiers: [{ group: "Término", option: "Medio", units: 2, products: 1 }],
    orders: null,
    ordersTruncated: false,
    unsold: [],
    engineering: null,
    options: {
      waiters: [{ id: "w1", name: "Ana", disabled: false }],
      categories: [{ id: "c1", label: "Bebidas", parentId: null, parentLabel: null }],
      products: [{ id: "m0", name: "Café especial", categoryId: "c1" }],
      tables: [],
      posChannel: false,
    },
    ...patch,
  };
}

async function pdfText(bytes: Uint8Array): Promise<string> {
  const doc = await getDocumentProxy(new Uint8Array(bytes));
  const { text } = await extractText(doc, { mergePages: true });
  return Array.isArray(text) ? text.join("\n") : (text ?? "");
}

describe("PDF del análisis de ventas", () => {
  it("genera un PDF válido con comercio, período, filtros y totales", async () => {
    const a = analysis({
      filters: parseSalesFilters(new URLSearchParams("periodo=30d&producto=m0&producto=m1&categoria=c1")),
      itemFilter: true,
      options: {
        ...analysis().options,
        products: [
          { id: "m0", name: "Café especial", categoryId: "c1" },
          { id: "m1", name: "Limonada", categoryId: "c1" },
        ],
      },
    });
    const sections = buildExportSections(a, ctx);
    const pdf = new Uint8Array(await renderSalesAnalysisPdf(a, sections, { ...ctx, currency: "COP" }));
    expect(Buffer.from(pdf.subarray(0, 4)).toString()).toBe("%PDF");
    const text = await pdfText(pdf);
    expect(text).toContain("Café Niño");
    expect(text).toContain(translate("title"));
    expect(text).toContain(translate("kpi.net"));
    expect(text).toContain("Café especial");
    expect((await PDFDocument.load(pdf)).getPageCount()).toBeGreaterThanOrEqual(1);
  });

  it("pagina muchas filas y conserva caracteres con tilde", async () => {
    const rows = Array.from({ length: 120 }, (_, i) => ({
      key: `x${i}`,
      menuItemId: `x${i}`,
      name: `Niño café ${i}`,
      categoryId: "c1",
      units: 1,
      netCents: 100_000,
      grossCents: 100_000,
      orders: 1,
    }));
    const a = analysis({ current: { ...analysis().current, products: rows } });
    const pdf = new Uint8Array(await renderSalesAnalysisPdf(a, buildExportSections(a, ctx), { ...ctx, currency: "COP" }));
    expect((await PDFDocument.load(pdf)).getPageCount()).toBeGreaterThan(1);
    expect(await pdfText(pdf)).toContain("Niño");
  });

  it("período vacío sin ventas", async () => {
    const a = analysis({ kpis: deriveKpis({ ...EMPTY_TOTALS }, null, null), current: { ...analysis().current, products: [] } });
    const pdf = new Uint8Array(await renderSalesAnalysisPdf(a, buildExportSections(a, ctx), { ...ctx, currency: "COP" }));
    expect(await pdfText(pdf)).toContain(translate("emptyPeriod"));
  });

  it("cabecera limpia en la primera página, encabezado corrido desde la 2 y «Página X de Y» en todas", async () => {
    const rows = Array.from({ length: 90 }, (_, i) => ({
      key: `x${i}`, menuItemId: `x${i}`, name: `Plato ${i}`, categoryId: "c1", units: 1, netCents: 100_000, grossCents: 100_000, orders: 1,
    }));
    const a = analysis({ current: { ...analysis().current, products: rows } });
    const pdf = new Uint8Array(await renderSalesAnalysisPdf(a, buildExportSections(a, ctx), { ...ctx, currency: "COP" }));
    const doc = await getDocumentProxy(new Uint8Array(pdf));
    const { text: pages } = await extractText(doc, { mergePages: false });
    const list = pages as string[];
    expect(list.length).toBeGreaterThan(1);
    const running = `Café Niño · ${translate("title")}`;
    expect(list[0]).not.toContain(running);
    list.slice(1).forEach((p) => expect(p).toContain(running));
    list.forEach((p, i) => expect(p).toContain(translate("export.pdfPage", { page: i + 1, total: list.length })));
    // La tabla que sigue en otra página repite su título y encabezados.
    expect(list.slice(1).join("\n")).toContain(translate("export.pdfContinued", { title: translate("products.title") }));
  });

  it("filtros legibles con nombres, variaciones sin glifos ausentes y emoji descartados", async () => {
    const a = analysis({
      filters: parseSalesFilters(new URLSearchParams("periodo=30d&producto=m0&producto=m1&categoria=c1")),
      itemFilter: true,
      options: {
        ...analysis().options,
        products: [{ id: "m0", name: "Café especial", categoryId: "c1" }, { id: "m1", name: "Limonada 🥥", categoryId: "c1" }],
      },
    });
    expect(appliedFilterLines(a, ctx)).toEqual([
      `${translate("dim.producto")}: Café especial, Limonada 🥥`,
      `${translate("dim.categoria")}: Bebidas`,
    ]);
    const text = await pdfText(new Uint8Array(await renderSalesAnalysisPdf(a, buildExportSections(a, ctx), { ...ctx, currency: "COP" })));
    expect(text).toContain("Café especial, Limonada");
    expect(text).not.toContain("🥥");
    // Las flechas son vectores: ni ▲/▼ ni cuadros vacíos en el texto.
    expect(text).not.toMatch(/[▲▼\uFFFD]/);
    expect(text).toContain("+20%");
  });

  it("mismos importes que la pantalla: formatMoney con la moneda del comercio", async () => {
    const a = analysis();
    // pdf.js devuelve el espacio duro del importe como espacio normal.
    const plain = (v: string) => v.replace(/\u00a0/g, " ");
    const text = plain(await pdfText(new Uint8Array(await renderSalesAnalysisPdf(a, buildExportSections(a, ctx), { ...ctx, currency: "COP" }))));
    expect(text).toContain(plain(formatMoney(a.kpis.netCents, { currency: "COP", locale: "es" })));
    expect(text).toContain(plain(formatMoney(2_000_000, { currency: "COP", locale: "es" })));
  });

  it("marcas del eje redondas que cubren el máximo", () => {
    expect(niceTicks(9_600_000)).toEqual([0, 2_500_000, 5_000_000, 7_500_000, 10_000_000]);
    expect(niceTicks(1)).toEqual([0, 1]);
    const ticks = niceTicks(793_000_000);
    expect(ticks[ticks.length - 1]).toBeGreaterThanOrEqual(793_000_000);
    expect(ticks.length).toBeLessThanOrEqual(6);
  });
});