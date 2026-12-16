// Fechas exportadas = fechas en pantalla, con los valores que el sistema
// ESCRIBE en cada campo (no con valores inventados): mediodía de Bogotá
// (17:00Z) de las fechas que elige el operador; instantes reales a cualquier
// hora —también 00:30Z, 04:59Z y 05:00Z, la noche en Bogotá—; las horas fijas
// del motor contable (05:00Z, 12:00Z, último instante del mes); y medianoche
// UTC exacta sólo donde la escribe un texto «AAAA-MM-DD» (extracto bancario,
// fecha de compra de un activo).
import { describe, expect, it } from "vitest";
import { formatDate } from "@/lib/format";
import { isoDateUtc } from "@/lib/erp/reports/period";
import { displayDay, isUtcMidnight, taxRowDay, taxRowTime } from "./exportDay";

/** Lo que pinta una pantalla con `formatDate` (zona por defecto: Bogotá). */
const bogotaScreen = (raw: string) => formatDate(raw, { locale: "es", dateStyle: "medium", timeStyle: undefined });
/** Lo que pinta una pantalla que toma el día UTC (`slice(0, 10)`, `fmtIsoDate`, DTO `toISOString().slice`). */
const utcScreen = (raw: string) => formatDate(`${raw.slice(0, 10)}T12:00:00Z`, { locale: "es", dateStyle: "medium", timeStyle: undefined, timeZone: "UTC" });
/** Lo que pinta el archivo: la celda fecha es ese día civil. */
const inFile = (day: string) => formatDate(`${day}T12:00:00Z`, { locale: "es", dateStyle: "medium", timeStyle: undefined, timeZone: "UTC" });

// Instantes reales: la hora de `receivedAt`/`paidAt` puede ser cualquiera
// (en producción, vencimientos por defecto a las 13Z, 18Z–23Z, 0Z, 1Z y 4Z).
const INSTANTS = [
  "2026-11-01T00:30:00.000Z", // 7:30 p. m. del 31 de octubre en Bogotá
  "2026-11-01T01:15:00.000Z",
  "2026-11-01T04:59:59.000Z", // 11:59 p. m. del 31 de octubre
  "2026-11-01T05:00:00.000Z", // 00:00 del 1 de noviembre
  "2026-11-01T13:10:00.000Z",
  "2026-11-30T23:45:00.000Z",
  "2026-12-01T04:30:00.000Z", // 11:30 p. m. del 30 de noviembre
];
const NOON_BOGOTA = ["2026-11-01T17:00:00.000Z", "2026-11-30T17:00:00.000Z"];

type Field = { field: string; writers: string; screen: "bogota" | "utc"; values: string[] };

const FIELDS: Field[] = [
  { field: "Expense.date (Gastos; Libros › gastos)", writers: "formulario (dateInputToIso, mediodía local) y gastos recurrentes (recurringCopyDate, 17:00Z)", screen: "bogota", values: [...NOON_BOGOTA, "2026-11-15T18:00:00.000Z", "2026-11-15T15:00:00.000Z"] },
  { field: "PurchaseOrder.invoiceDueAt (Libros › Compras)", writers: "formulario de Compras (17:00Z) o recepción + días de crédito (instante)", screen: "bogota", values: [...NOON_BOGOTA, ...INSTANTS] },
  { field: "PurchaseOrder.receivedAt (Libros › Compras; Gastos › no inventariables)", writers: "recepción completa (now)", screen: "bogota", values: INSTANTS },
  { field: "PurchaseOrder.paidAt (Libros › Compras)", writers: "pago con fecha elegida (17:00Z) o sin ella (now)", screen: "bogota", values: [...NOON_BOGOTA, ...INSTANTS] },
  { field: "Order.paidAt (Libro de ventas)", writers: "cobro (instante)", screen: "bogota", values: INSTANTS },
  { field: "JournalEntry.date (Diario, Comprobantes, Libro diario, Libro mayor)", writers: "motor (05:00Z, último instante del mes/año), manuales y declaraciones (12:00Z), banco (00:00Z del movimiento)", screen: "utc", values: ["2026-11-01T05:00:00.000Z", "2026-11-30T23:59:59.999Z", "2026-12-31T23:59:59.999Z", "2026-11-15T12:00:00.000Z", "2026-11-01T00:00:00.000Z"] },
  { field: "BankStatementLine.date (Bancos)", writers: "importación del extracto (Date.UTC de «AAAA-MM-DD»)", screen: "utc", values: ["2026-11-01T00:00:00.000Z", "2026-11-30T00:00:00.000Z"] },
  { field: "FixedAsset.purchaseDate (Activos)", writers: "parsePurchaseDate («AAAA-MM-DD» → 00:00Z)", screen: "utc", values: ["2026-11-01T00:00:00.000Z"] },
  { field: "DeferredItem.startDate (Diferidos)", writers: "parseEntryDate (12:00Z)", screen: "utc", values: ["2026-11-01T12:00:00.000Z"] },
  { field: "SupplierCreditNote.date (Notas crédito de proveedores)", writers: "noonBogota (17:00Z)", screen: "utc", values: NOON_BOGOTA },
];

describe.each(FIELDS)("$field — escrito por: $writers", ({ screen, values }) => {
  it.each(values)("%s: la regla única da el día que muestra su pantalla", (raw) => {
    const shown = screen === "bogota" ? bogotaScreen(raw) : utcScreen(raw);
    expect(inFile(displayDay(raw))).toBe(shown);
  });
});

describe("la regla", () => {
  it("medianoche UTC exacta = día de calendario; lo demás, día civil en Bogotá", () => {
    expect(displayDay("2026-11-01T00:00:00.000Z")).toBe("2026-11-01");
    expect(displayDay("2026-11-01T00:30:00.000Z")).toBe("2026-10-31");
    expect(displayDay("2026-11-01T04:59:59.000Z")).toBe("2026-10-31");
    expect(displayDay("2026-11-01T05:00:00.000Z")).toBe("2026-11-01");
    expect(displayDay("2026-11-01T17:00:00.000Z")).toBe("2026-11-01");
    expect(isUtcMidnight(new Date("2026-11-01T00:00:00.001Z"))).toBe(false);
  });

  it("impuestos: factura, pedido y compra con su día en Bogotá; lo demás con el día UTC de su ISO (como `AuxiliariesPanel`)", () => {
    expect(taxRowDay("2026-11-01T00:30:00.000Z", "invoice")).toBe("2026-10-31");
    expect(taxRowDay("2026-11-01T00:30:00.000Z", "purchase")).toBe("2026-10-31");
    expect(taxRowDay("2026-11-01T00:30:00.000Z", "credit_note")).toBe("2026-11-01");
    expect(taxRowDay("2026-11-15T17:00:00.000Z", "expense")).toBe("2026-11-15");
    expect(taxRowDay(null, "invoice")).toBeNull();
  });
});

// Discrepancias QUE YA EXISTEN entre pantallas (no se corrigen en este PR:
// las decide el dueño con su contador). Cada exportación reproduce SU pantalla.
describe("discrepancias existentes entre pantallas (documentadas)", () => {
  it("vencimiento por defecto de una compra recibida de noche: Libros › Compras (Bogotá) y Cartera/Proveedores (UTC) muestran días distintos", () => {
    const dueInstant = new Date("2026-12-11T00:42:00.000Z"); // recibida a las 7:42 p. m. + 30 días
    expect(displayDay(dueInstant)).toBe("2026-12-10"); // Libros › Compras (formatDate)
    expect(isoDateUtc(dueInstant)).toBe("2026-12-11"); // Cartera (carteraQueries: isoDateUtc)
  });

  it("nota crédito de venta creada de noche: los auxiliares de impuestos la fechan con el día UTC", () => {
    expect(taxRowDay("2026-11-01T01:00:00.000Z", "credit_note")).toBe("2026-11-01"); // en Bogotá era el 31/10
  });
});

describe("taxRowTime (Excel/PDF de impuestos: la hora real al lado de la fecha, como la pantalla)", () => {
  it("factura, pedido y compra: la hora de Bogotá; con corte 5 la de la 00:30 del 1-dic es del período de noviembre", () => {
    // 1-dic 00:30 en Bogotá = 05:30Z: fecha 2026-12-01, hora 00:30.
    expect(taxRowDay("2026-12-01T05:30:00.000Z", "invoice")).toBe("2026-12-01");
    expect(taxRowTime("2026-12-01T05:30:00.000Z", "invoice")).toBe("00:30");
    expect(taxRowTime("2026-12-01T04:30:00.000Z", "order")).toBe("23:30");
    expect(taxRowDay("2026-12-01T02:00:00.000Z", "purchase")).toBe("2026-11-30");
    expect(taxRowTime("2026-12-01T02:00:00.000Z", "purchase")).toBe("21:00");
  });
  it("cobro EXACTAMENTE a medianoche UTC (19:00:00.000 del 30-nov en Bogotá): día y hora coherentes entre sí y con la pantalla", () => {
    const at = "2026-12-01T00:00:00.000Z";
    for (const kind of ["invoice", "order", "purchase"]) {
      expect(taxRowDay(at, kind), kind).toBe("2026-11-30");
      expect(taxRowTime(at, kind), kind).toBe("19:00");
    }
    // Lo que pinta la pantalla (AuxiliariesPanel: formatDate en Bogotá).
    const screen = formatDate(at, { locale: "es", dateStyle: "short", timeStyle: "short" });
    expect(screen).toMatch(/^30\/11\/(20)?26/);
    expect(screen).toMatch(/7:00\s?p\.\s?m\./);
    // `displayDay` (Gastos, Libros, Cartera, Bancos, Activos) no cambia: medianoche UTC = día de calendario.
    expect(displayDay(at)).toBe("2026-12-01");
  });
  it("lo demás (gastos, notas crédito, libro, devoluciones): sin hora", () => {
    expect(taxRowTime("2026-11-30T17:00:00.000Z", "expense")).toBeNull();
    expect(taxRowTime("2026-11-30T12:00:00.000Z", "credit_note")).toBeNull();
    expect(taxRowTime("2026-11-30T05:00:00.000Z", null)).toBeNull();
    expect(taxRowTime(null, "invoice")).toBeNull();
    expect(taxRowTime("2026-11-30", "invoice")).toBeNull();
  });
});
