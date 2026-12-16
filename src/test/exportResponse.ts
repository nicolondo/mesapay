// Ayudantes de prueba para las exportaciones Excel/PDF: leer lo que la ruta
// devolvió (hojas con sus valores tipados y texto del PDF).
import ExcelJS from "exceljs";
import { extractText, getDocumentProxy } from "unpdf";

export type SheetDump = { name: string; rows: ExcelJS.CellValue[][]; frozenRow: number };

/** Hojas del .xlsx: valores por fila (índice 0 = columna A) y fila congelada. */
export async function xlsxSheets(res: Response): Promise<SheetDump[]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load((await res.arrayBuffer()) as ArrayBuffer);
  return wb.worksheets.map((ws) => {
    const rows: ExcelJS.CellValue[][] = [];
    ws.eachRow({ includeEmpty: true }, (row, n) => {
      const values = row.values as ExcelJS.CellValue[];
      rows[n - 1] = values.slice(1);
    });
    const view = ws.views[0] as { ySplit?: number } | undefined;
    return { name: ws.name, rows: Array.from(rows, (r) => r ?? []), frozenRow: view?.ySplit ?? 0 };
  });
}

/** Filas de datos (después del encabezado congelado) de una hoja. */
export function dataRows(sheet: SheetDump): ExcelJS.CellValue[][] {
  return sheet.rows.slice(sheet.frozenRow);
}

/** Encabezados de columna (la fila congelada). */
export function headerRow(sheet: SheetDump): ExcelJS.CellValue[] {
  return sheet.rows[sheet.frozenRow - 1] ?? [];
}

/** Texto del PDF (todas las páginas) y cantidad de páginas. */
export async function pdfText(res: Response): Promise<{ text: string; pages: number }> {
  const pdf = await getDocumentProxy(new Uint8Array(await res.arrayBuffer()));
  const { text } = await extractText(pdf, { mergePages: true });
  return { text, pages: pdf.numPages };
}

/** Dobles de lo que la capa común consulta del comercio (nombre, NIT, moneda). */
export const exportTenant = { name: "Casa Teresita", taxId: "900.373.076-4", legalEntity: null };
