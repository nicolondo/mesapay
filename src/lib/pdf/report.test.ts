import { afterEach, describe, expect, it, vi } from "vitest";
import { extractText, getDocumentProxy } from "unpdf";

const reads = vi.hoisted(() => ({ count: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: ((...args: Parameters<typeof actual.readFile>) => { reads.count++; return actual.readFile(...args); }) as typeof actual.readFile };
});

import { CW, PdfReport, fitText, niceTicks } from "./report";

const labels = {
  running: "Comercio · Reporte",
  footer: "Comercio · MESAPAY",
  page: (p: number, n: number) => `Página ${p} de ${n}`,
  continued: (s: string) => `${s} (continuación)`,
  moreColumns: (s: string) => `${s}: más columnas`,
};
const BOTTOM = 56;

async function pages(bytes: Uint8Array) {
  const { text } = await extractText(await getDocumentProxy(new Uint8Array(bytes)), { mergePages: false });
  return text as string[];
}

afterEach(() => { reads.count = 0; });

describe("cabecera del PDF (revisión)", () => {
  it("con muchísimos filtros salta de página y nunca baja del margen inferior", async () => {
    const report = await PdfReport.create(labels, { title: "Prueba" });
    const filters = Array.from({ length: 30 }, (_, i) =>
      `Producto: ${Array.from({ length: 5 }, (_, j) => `Plato con un nombre bastante largo número ${i}-${j}`).join(", ")}`);
    // Altura de cada texto dibujado: ninguno por debajo del margen del pie.
    const lows: number[] = [];
    const draw = report.text.bind(report);
    report.text = (value, x, at, ...rest) => { lows.push(at); return draw(value, x, at, ...rest); };
    report.header({ eyebrow: "Comercio", title: "Análisis de ventas", meta: [["Período", ["Octubre"]], ["Filtros aplicados", filters]] });
    expect(report.pdf.getPageCount()).toBeGreaterThan(1);
    expect(report.y).toBeGreaterThanOrEqual(BOTTOM);
    expect(Math.min(...lows)).toBeGreaterThanOrEqual(BOTTOM);
    const text = (await pages(await report.finish())).join("\n");
    expect(text).toContain("número 29-4");
    expect(text).toContain("Página 2 de");
  });

  it("un nombre de comercio larguísimo se corta con «…» dentro del ancho", async () => {
    const report = await PdfReport.create(labels, { title: "Prueba" });
    const name = "Restaurante Parrilla y Asadero Tradicional de la Familia Rodríguez Hermanos Sucursal Centro Histórico";
    expect(report.fonts.bold.widthOfTextAtSize(name.toUpperCase(), 9)).toBeGreaterThan(CW);
    report.header({ eyebrow: name, title: "Análisis", meta: [] });
    const [first] = await pages(await report.finish());
    expect(first).toContain(fitText(name.toUpperCase(), report.fonts.bold, 9, CW));
    expect(first).toContain("…");
  });
});

describe("texto y fuentes", () => {
  it("el espacio fino duro (U+202F) se vuelve NBSP en vez de desaparecer; emoji fuera", async () => {
    const report = await PdfReport.create(labels, { title: "Prueba" });
    expect(report.clean("1 000 €")).toBe("1 000 €");
    expect(report.clean("$ 96,000")).toBe("$ 96,000");
    expect(report.clean("Limonada 🥥\tfría")).toBe("Limonada fría");
  });

  it("las fuentes se leen del disco una sola vez por proceso", async () => {
    await PdfReport.create(labels, { title: "a" });
    const after = reads.count;
    await PdfReport.create(labels, { title: "b" });
    await PdfReport.create(labels, { title: "c" });
    expect(reads.count).toBe(after);
  });

  it("marcas del eje redondas", () => {
    expect(niceTicks(9_600_000)).toEqual([0, 2_500_000, 5_000_000, 7_500_000, 10_000_000]);
  });
});
