// Capa común de exportación: Excel con números, fechas y formatos de
// verdad; PDF con cabecera, filtros, totales y páginas; nombres seguros.
import { describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import { extractText, getDocumentProxy } from "unpdf";
import es from "../../../messages/es.json";
import en from "../../../messages/en.json";
import { renderPdf } from "./pdf";
import { renderXlsx, sheetName } from "./xlsx";
import { col, date, docRowCount, exportFilename, int, money, pct, text, wantsLandscape, type ExportDoc } from "./reportDoc";
import { renderExport } from "./respond";
import { formatMoney } from "@/lib/format";
import { testContext } from "@/test/exportDoc";

const doc = (over: Partial<ExportDoc> = {}): ExportDoc => ({
  fileBase: "pyg-2026-11",
  title: "Estado de resultados",
  period: "1 nov. 2026 – 30 nov. 2026",
  filters: [{ label: "Centro de costos", value: "Cocina" }],
  sections: [
    {
      title: "Resultado",
      labelColumn: 1,
      columns: [col("Código", "text"), col("Concepto", "text"), col("Fecha", "date"), col("Valor", "money"), col("Margen", "pct"), col("Movs.", "int")],
      rows: [
        { kind: "heading", cells: [text(""), text("Ingresos"), date(null), money(null), pct(null), int(null)] },
        { level: 1, cells: [text("4135"), text("Ventas de restaurante"), date("2026-11-30"), money(48_350_000_00), pct(0.62), int(812)] },
        { level: 1, cells: [text("5305"), text("Gastos financieros"), date("2026-11-30T15:00:00Z"), money(-1_250_500_00), pct(-0.03), int(14)] },
        { kind: "total", cells: [text(""), text("Utilidad neta"), date(null), money(47_099_500_00), pct(null), int(null)] },
      ],
    },
  ],
  ...over,
});

async function load(buf: Buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  return wb;
}

describe("exportFilename", () => {
  it("descriptivo y seguro: sin tildes, comillas, rutas ni dobles guiones", () => {
    expect(exportFilename("pyg-2026-11", "Casa Teresita", "xlsx")).toBe("pyg-2026-11-casa-teresita.xlsx");
    expect(exportFilename("libro mayor 2026", '../Ñandú "Café" & Co.', "pdf")).toBe("libro-mayor-2026-nandu-cafe-co.pdf");
    expect(exportFilename("", "🍕🍕", "pdf")).toBe("reporte.pdf");
  });
});

describe("celdas numéricas", () => {
  it("un cero negativo (−consumo con consumo 0) se guarda como 0: nada de «-$ 0»", () => {
    expect(Object.is((money(-0) as { cents: number }).cents, 0)).toBe(true);
    expect(Object.is((int(-0) as { v: number }).v, 0)).toBe(true);
    expect(Object.is((pct(-0) as { v: number }).v, 0)).toBe(true);
    expect((money(-150) as { cents: number }).cents).toBe(-150);
    expect((money(null) as { cents: null }).cents).toBeNull();
  });
});

describe("sheetName", () => {
  it("≤ 31 caracteres, sin caracteres prohibidos y único", () => {
    const used = new Set<string>();
    expect(sheetName("Ventas: [noviembre]/2026", used)).toBe("Ventas noviembre 2026");
    const long = sheetName("Movimiento auxiliar por cuenta y tercero del periodo", used);
    expect(long.length).toBeLessThanOrEqual(31);
    expect(sheetName("Ventas: [noviembre]/2026", used)).toBe("Ventas noviembre 2026 (2)");
  });
});

describe("renderXlsx", () => {
  it("en conciliación sólo la diferencia se marca en rojo, no el signo negativo de un pago", async () => {
    const d = doc();
    d.sections[0]!.additionalTables = [{
      title: "Conciliación", redColumns: [1], columns: [col("Pagos", "money"), col("Diferencia", "money")],
      rows: [{ kind: "total", cells: [money(-18_000_00), money(-1_000_00)] }],
    }];
    const [sheet] = (await load(await renderXlsx(d, testContext()))).worksheets;
    const row = sheet!.getRow(sheet!.rowCount);
    expect(row.getCell(1).value).toBe(-18000);
    expect(row.getCell(1).numFmt).not.toContain("[Red]");
    expect(row.getCell(1).font.color?.argb).not.toBe("FFB42318");
    expect(row.getCell(2).font.color?.argb).toBe("FFB42318");
  });

  it("encabezado del comercio, panel congelado e importes como números con moneda", async () => {
    const wb = await load(await renderXlsx(doc(), testContext()));
    const ws = wb.worksheets[0]!;
    expect(ws.name).toBe("Resultado");
    const col1 = (n: number) => String(ws.getRow(n).getCell(1).value ?? "");
    expect(col1(1)).toBe("Casa Teresita");
    expect(col1(2)).toBe("NIT: 900.373.076-4");
    expect(col1(3)).toBe("Estado de resultados");
    expect(col1(4)).toContain("Periodo: 1 nov. 2026");
    expect(col1(5)).toBe("Filtros aplicados: Centro de costos: Cocina");
    expect(col1(6)).toMatch(/^Generado: /);
    const view = ws.views[0] as { state: string; ySplit: number };
    expect(view.state).toBe("frozen");
    const head = ws.getRow(view.ySplit);
    expect(head.getCell(4).value).toBe("Valor");
    expect(head.font?.bold).toBe(true);
    const line = ws.getRow(view.ySplit + 2);
    expect(line.getCell(4).value).toBe(48_350_000);
    expect(typeof line.getCell(4).value).toBe("number");
    expect(line.getCell(4).numFmt).toBe('"$" #,##0;[Red]-"$" #,##0');
    expect(line.getCell(3).value).toEqual(new Date(Date.UTC(2026, 10, 30)));
    expect(line.getCell(3).numFmt).toBe("dd/mm/yyyy");
    expect(line.getCell(5).numFmt).toBe("0.0%;[Red]-0.0%");
    expect(line.getCell(2).alignment?.indent).toBe(1);
    expect(line.outlineLevel).toBe(1);
    const negative = ws.getRow(view.ySplit + 3);
    expect(negative.getCell(4).value).toBe(-1_250_500);
    // Una fecha con hora se guarda como su día civil.
    expect(negative.getCell(3).value).toEqual(new Date(Date.UTC(2026, 10, 30)));
    const total = ws.getRow(view.ySplit + 4);
    expect(total.font?.bold).toBe(true);
    expect(total.getCell(4).border?.bottom?.style).toBe("double");
    expect(ws.getColumn(2).width).toBeGreaterThanOrEqual(22);
  });

  it("moneda con decimales (MXN) y fechas en inglés", async () => {
    const wb = await load(await renderXlsx(doc(), testContext({ currency: "MXN" }, en as unknown as typeof es, "en")));
    const ws = wb.worksheets[0]!;
    const view = ws.views[0] as { ySplit: number };
    const line = ws.getRow(view.ySplit + 2);
    expect(line.getCell(4).numFmt).toBe('"$" #,##0.00;[Red]-"$" #,##0.00');
    expect(line.getCell(3).numFmt).toBe("mm/dd/yyyy");
    expect(String(ws.getRow(2).getCell(1).value)).toBe("NIT: 900.373.076-4");
    expect(String(ws.getRow(4).getCell(1).value)).toMatch(/^Period: /);
  });

  it("sin filas: lo dice; texto con control o «=» queda como texto", async () => {
    const empty = doc({
      sections: [
        { title: "Vacía", columns: [col("A", "text")], rows: [] },
        { title: "Texto", columns: [col("A", "text")], rows: [{ cells: [text("=HYPERLINK(\"x\")\u0007")] }] },
      ],
    });
    const wb = await load(await renderXlsx(empty, testContext()));
    const [first, second] = wb.worksheets;
    const after = (ws: ExcelJS.Worksheet) => ws.getRow((ws.views[0] as { ySplit: number }).ySplit + 1).getCell(1);
    expect(after(first!).value).toBe("Sin datos para este periodo.");
    // Texto que Excel (o una hoja reexportada a CSV) tomaría como fórmula: con «'»
    // delante y formato texto (@), como el Excel del análisis de ventas.
    expect(after(second!).value).toBe(`'=HYPERLINK("x")`);
    expect(after(second!).type).toBe(ExcelJS.ValueType.String);
    expect(after(second!).numFmt).toBe("@");
  });
});

describe("tablas anchas en PDF", () => {
  const wide = (figures: number) =>
    doc({
      sections: [{
        title: "Gastos",
        columns: [col("Consecutivo", "text"), col("Proveedor", "text"), ...Array.from({ length: figures }, (_, i) => col(`Cifra ${i + 1}`, "money")), col("ReteICA", "money")],
        rows: [
          { cells: [text("G-0001"), text("Lácteos del Valle S.A.S."), ...Array.from({ length: figures }, () => money(123_456_789_00)), money(0)] },
          { kind: "total", cells: [text("Total"), text(""), ...Array.from({ length: figures }, () => money(123_456_789_00)), money(null)] },
        ],
      }],
    });

  it("si no cabe, quita las columnas de cifras sin un solo valor (y lo dice) antes de partir; el Excel las conserva", async () => {
    const big = wide(13);
    const { text: pdfText } = await extractText(await getDocumentProxy(await renderPdf(big, testContext())), { mergePages: true });
    expect(pdfText).toContain("Columnas sin valores en el período (no se muestran en el PDF; sí en el Excel): ReteICA.");
    const wb = await load(await renderXlsx(big, testContext()));
    const ws = wb.worksheets[0]!;
    expect(ws.getRow((ws.views[0] as { ySplit: number }).ySplit).values).toContain("ReteICA");
  });

  it("si cabe completa, no quita nada", async () => {
    const { text: pdfText } = await extractText(await getDocumentProxy(await renderPdf(wide(3), testContext())), { mergePages: true });
    expect(pdfText).toContain("ReteICA");
    expect(pdfText).not.toContain("Columnas sin valores");
  });
});

describe("renderPdf", () => {
  it("cabecera con comercio, NIT, período, filtros y generación; cifras y total", async () => {
    const bytes = await renderPdf(doc(), testContext());
    const pdf = await getDocumentProxy(bytes);
    const { text: content } = await extractText(pdf, { mergePages: true });
    for (const s of ["CASA TERESITA", "Estado de resultados", "900.373.076-4", "Centro de costos: Cocina", "Generado", "Utilidad neta", "Página 1 de 1"]) {
      expect(content).toContain(s);
    }
    expect(content).toContain(formatMoney(48_350_000_00, { currency: "COP", locale: "es" }).replace(/\u00a0/g, " "));
    expect(content).toContain(formatMoney(-1_250_500_00, { currency: "COP", locale: "es" }).replace(/\u00a0/g, " "));
    // Fechas con año completo; en encabezados y totales lo vacío va en blanco.
    expect(content).toContain("30/11/2026");
    expect(content).toMatch(/Ingresos 4135/);
  });

  it("apaisado con muchas columnas; varias páginas repiten el encabezado", async () => {
    const many = doc({
      sections: [
        {
          title: "Libro",
          columns: Array.from({ length: 8 }, (_, i) => col(`Columna ${i + 1}`, i < 2 ? "text" : "money")),
          rows: Array.from({ length: 120 }, (_, r) => ({
            cells: Array.from({ length: 8 }, (_, i) => (i < 2 ? text(`Fila ${r + 1}`) : money((r + 1) * 1_000_00))),
          })),
        },
      ],
    });
    expect(wantsLandscape(many)).toBe(true);
    const bytes = await renderPdf(many, testContext());
    const pdf = await getDocumentProxy(bytes);
    expect(pdf.numPages).toBeGreaterThan(1);
    const page = await pdf.getPage(1);
    const [, , w, h] = page.view;
    expect(w).toBeGreaterThan(h);
    const { text: pages } = await extractText(pdf, { mergePages: false });
    expect(pages[1]).toContain("Libro (continuación)");
    expect(pages[1]).toMatch(/Columna\s+3/);
    expect(pages[1]).toMatch(/Fila \d+/);
    expect(pages.at(-1)).toContain(`Página ${pdf.numPages} de ${pdf.numPages}`);
  });
});

describe("límites", () => {
  it("el tope del PDF cuenta también las filas de pagos y conciliación", async () => {
    const d = doc();
    const columns = [col("Importe", "money")];
    d.sections[0]!.additionalTables = [
      { title: "Pagos", columns, rows: Array.from({ length: 5996 }, () => ({ cells: [money(-100)] })) },
      { title: "Conciliación", columns, rows: [{ cells: [money(0)] }] },
    ];
    expect(docRowCount(d)).toBe(6001);
    expect((await renderExport(d, "pdf", testContext())).status).toBe(413);
  });

  it("413 si el documento supera el tope del formato", async () => {
    const big = doc({
      sections: [{ title: "X", columns: [col("A", "int")], rows: Array.from({ length: 6_001 }, (_, i) => ({ cells: [int(i)] })) }],
    });
    expect(docRowCount(big)).toBe(6_001);
    const res = await renderExport(big, "pdf", testContext());
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: "too_large", format: "pdf", limit: 6_000 });
    const ok = await renderExport(big, "xlsx", testContext());
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Content-Disposition")).toBe('attachment; filename="pyg-2026-11-casa-teresita.xlsx"');
  });
});
