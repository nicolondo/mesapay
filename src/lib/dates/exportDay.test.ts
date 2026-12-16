// Inventario de fechas exportadas: para cada campo que sale en un Excel/PDF
// de Contabilidad, el día del archivo es el MISMO que pinta la pantalla para
// ese registro, con el formateador exacto de la pantalla, en los bordes:
// medianoche UTC del día 1, mediodía de Bogotá, 00:00 de Bogotá, 11:30 p. m.
// de Bogotá del último día y el último instante UTC del mes.
import { describe, expect, it } from "vitest";
import { formatDate } from "@/lib/format";
import { calendarDayOf } from "@/lib/erp/businessDays";
import { calendarDay, instantDay, taxRowDay } from "./exportDay";

/** Lo que muestra la pantalla, como texto: el formateador real con sus opciones. */
const shown = (raw: string, timeZone?: string) =>
  formatDate(raw, { locale: "es", dateStyle: "medium", timeStyle: undefined, ...(timeZone ? { timeZone } : {}) });
/** Lo que muestra el archivo (la celda fecha se escribe como ese día civil). */
const exported = (day: string) => formatDate(`${day}T12:00:00Z`, { locale: "es", dateStyle: "medium", timeStyle: undefined, timeZone: "UTC" });

const BORDERS = {
  midnightUtcDay1: "2026-11-01T00:00:00.000Z",
  bogotaMidnightDay1: "2026-11-01T05:00:00.000Z",
  bogotaNoonDay30: "2026-11-30T17:00:00.000Z",
  bogota2330Day30: "2026-12-01T04:30:00.000Z",
  lastUtcInstant: "2026-11-30T23:59:59.999Z",
};

type Field = {
  file: string;
  field: string;
  kind: "instante" | "calendario";
  /** Zona del formateador de la pantalla (sin zona = Bogotá, la de `formatDate`). */
  screenZone?: "UTC";
  exportDay: (raw: string) => string;
};

// Campos que llegan como Date/ISO a la exportación. (Los que ya llegan como
// «YYYY-MM-DD» —activos, diferidos, cartera, proveedores, notas crédito, nota
// crédito del libro de ventas— salen tal cual y la pantalla los pinta en UTC.)
const FIELDS: Field[] = [
  { file: "Gastos", field: "Expense.date", kind: "calendario", screenZone: "UTC", exportDay: calendarDay },
  { file: "Libro de compras", field: "PurchaseOrder.invoiceDueAt", kind: "calendario", screenZone: "UTC", exportDay: calendarDay },
  { file: "Libro de ventas", field: "Order.paidAt", kind: "instante", exportDay: instantDay },
  { file: "Libro de compras / Gastos (no inventariables)", field: "PurchaseOrder.receivedAt", kind: "instante", exportDay: instantDay },
  { file: "Libro de compras", field: "PurchaseOrder.paidAt", kind: "instante", exportDay: instantDay },
  { file: "Diario / Comprobantes / Libro diario / Libro mayor", field: "JournalEntry.date", kind: "calendario", screenZone: "UTC", exportDay: (r) => r.slice(0, 10) },
  { file: "Bancos", field: "BankStatementLine.date", kind: "calendario", screenZone: "UTC", exportDay: (r) => r.slice(0, 10) },
  { file: "Impuestos (factura, pedido, compra)", field: "dateIso de un instante", kind: "instante", exportDay: (r) => taxRowDay(r, "invoice")! },
  { file: "Impuestos (gasto, nota crédito, asiento)", field: "dateIso de un día", kind: "calendario", screenZone: "UTC", exportDay: (r) => taxRowDay(r, "expense")! },
];

describe.each(FIELDS)("$file · $field ($kind)", ({ exportDay, screenZone }) => {
  it.each(Object.entries(BORDERS))("%s: el archivo muestra el mismo día que la pantalla", (_, raw) => {
    expect(exported(exportDay(raw))).toBe(shown(raw, screenZone));
  });
});

describe("las dos reglas", () => {
  it("instante → día civil en Bogotá: la venta de las 11:30 p. m. del 30 es del 30", () => {
    expect(instantDay(BORDERS.bogota2330Day30)).toBe("2026-11-30");
    expect(instantDay(BORDERS.bogotaMidnightDay1)).toBe("2026-11-01");
    expect(instantDay(new Date(BORDERS.midnightUtcDay1))).toBe("2026-10-31");
  });

  it("fecha de calendario → su día UTC, idéntico a `calendarDayOf` del motor: la medianoche UTC del 1 es del 1", () => {
    for (const raw of Object.values(BORDERS)) expect(calendarDay(raw)).toBe(calendarDayOf(new Date(raw)));
    expect(calendarDay(BORDERS.midnightUtcDay1)).toBe("2026-11-01");
    expect(calendarDay(BORDERS.bogotaNoonDay30)).toBe("2026-11-30");
  });

  it("impuestos: sólo factura, pedido y compra son instantes; un ISO de día pasa tal cual", () => {
    expect(taxRowDay(BORDERS.bogota2330Day30, "purchase")).toBe("2026-11-30");
    expect(taxRowDay(BORDERS.bogota2330Day30, "order")).toBe("2026-11-30");
    expect(taxRowDay(BORDERS.bogota2330Day30, "credit_note")).toBe("2026-12-01");
    expect(taxRowDay("2026-11-01", "invoice")).toBe("2026-11-01");
    expect(taxRowDay(null, "invoice")).toBeNull();
  });
});
