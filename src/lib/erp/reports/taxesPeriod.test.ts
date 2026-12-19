import { describe, expect, it } from "vitest";
import { bogotaBusinessDateIso } from "@/lib/bogota";
import { businessDaysOfMonth, businessMonthRange } from "../businessDays";
import { creditNoteFiscalDate } from "../creditNoteLedger";
import { businessDayStartLabel, businessPeriodRange, taxPeriodRanges } from "./taxesPeriod";

/** Instante a partir de una hora de BOGOTÁ (UTC−5, sin horario de verano). */
const bogota = (local: string) => new Date(`${local}:00.000-05:00`);
const inRange = (at: Date, r: { from: Date; to: Date }) => at >= r.from && at < r.to;
const iso = (r: { from: Date; to: Date }) => ({ from: r.from.toISOString(), to: r.to.toISOString() });

describe("taxPeriodRanges — el período de impuestos es el del motor", () => {
  const NOV = { desde: "2026-11-01", hasta: "2026-11-30" };

  it("con corte 5: los días de negocio 1..30 van del 1-nov 05:00 al 1-dic 05:00 (Bogotá)", () => {
    const { business, calendar, fiscal } = taxPeriodRanges(NOV, 5);
    expect(iso(business)).toEqual({ from: "2026-11-01T10:00:00.000Z", to: "2026-12-01T10:00:00.000Z" });
    // Campos FECHA y asientos: el día calendario UTC (los diarios van a las 05:00Z de su día).
    expect(iso(calendar)).toEqual({ from: "2026-11-01T00:00:00.000Z", to: "2026-12-01T00:00:00.000Z" });
    // Días civiles de Bogotá (notas crédito sin aceptar).
    expect(iso(fiscal)).toEqual({ from: "2026-11-01T05:00:00.000Z", to: "2026-12-01T05:00:00.000Z" });
  });

  it("es EXACTAMENTE el mes de negocio con el que el motor carga los hechos (businessMonthRange)", () => {
    for (const month of ["2026-01", "2026-02", "2026-11", "2026-12", "2028-02"]) {
      for (const cutoff of [0, 3, 5, 6]) {
        const days = businessDaysOfMonth(month, cutoff);
        const period = { desde: days[0]!.day, hasta: days[days.length - 1]!.day };
        expect(iso(taxPeriodRanges(period, cutoff).business)).toEqual(iso(businessMonthRange(month, cutoff)!));
      }
    }
  });

  it("bordes del FINAL del mes: lo de la noche del 30 y la madrugada del 1 hasta las 04:59 es de noviembre", () => {
    const { business } = taxPeriodRanges(NOV, 5);
    for (const t of ["2026-11-30T19:00", "2026-11-30T23:30", "2026-12-01T00:30", "2026-12-01T04:59"]) {
      expect(inRange(bogota(t), business), t).toBe(true);
      expect(bogotaBusinessDateIso(bogota(t), 5).slice(0, 7), t).toBe("2026-11");
    }
    expect(inRange(bogota("2026-12-01T05:00"), business)).toBe(false);
  });

  it("bordes del INICIO del mes: 23:30 del 31-oct, 00:30 y 04:59 del 1-nov son de octubre; las 05:00 ya es noviembre", () => {
    const { business } = taxPeriodRanges(NOV, 5);
    for (const t of ["2026-10-31T23:30", "2026-11-01T00:30", "2026-11-01T04:59"]) {
      expect(inRange(bogota(t), business), t).toBe(false);
    }
    expect(inRange(bogota("2026-11-01T05:00"), business)).toBe(true);
  });

  it("antes cortaba a medianoche UTC (19:00 de Bogotá): la venta de las 19:30 del 30 caía en diciembre", () => {
    const sale = bogota("2026-11-30T19:30");
    expect(sale.toISOString()).toBe("2026-12-01T00:30:00.000Z");
    expect(inRange(sale, taxPeriodRanges(NOV, 5).calendar)).toBe(false); // regla vieja
    expect(inRange(sale, taxPeriodRanges(NOV, 5).business)).toBe(true); // regla nueva
  });

  it("cambio de año: lo del 31-dic a las 23:30 y del 1-ene a las 04:59 es de 2026; las 05:00 del 1-ene ya es 2027", () => {
    const dec = taxPeriodRanges({ desde: "2026-12-01", hasta: "2026-12-31" }, 5).business;
    const jan = taxPeriodRanges({ desde: "2027-01-01", hasta: "2027-01-31" }, 5).business;
    expect(iso(dec)).toEqual({ from: "2026-12-01T10:00:00.000Z", to: "2027-01-01T10:00:00.000Z" });
    for (const t of ["2026-12-31T23:30", "2027-01-01T00:30", "2027-01-01T04:59"]) {
      expect(inRange(bogota(t), dec), t).toBe(true);
      expect(inRange(bogota(t), jan), t).toBe(false);
    }
    expect(inRange(bogota("2027-01-01T05:00"), jan)).toBe(true);
    // El año completo también: días de negocio 1-ene..31-dic.
    expect(iso(taxPeriodRanges({ desde: "2026-01-01", hasta: "2026-12-31" }, 5).business)).toEqual({
      from: "2026-01-01T10:00:00.000Z",
      to: "2027-01-01T10:00:00.000Z",
    });
  });

  it("febrero (28 y 29 días): el último día de negocio llega hasta el 1-mar a las 05:00", () => {
    expect(iso(taxPeriodRanges({ desde: "2026-02-01", hasta: "2026-02-28" }, 5).business)).toEqual({
      from: "2026-02-01T10:00:00.000Z",
      to: "2026-03-01T10:00:00.000Z",
    });
    const leap = taxPeriodRanges({ desde: "2028-02-01", hasta: "2028-02-29" }, 5).business;
    expect(iso(leap)).toEqual({ from: "2028-02-01T10:00:00.000Z", to: "2028-03-01T10:00:00.000Z" });
    expect(inRange(bogota("2028-03-01T04:59"), leap)).toBe(true);
    expect(inRange(bogota("2028-02-29T23:59"), leap)).toBe(true);
    expect(inRange(bogota("2028-03-01T05:00"), leap)).toBe(false);
  });

  it("rango libre: «del 10 al 12» son los días de negocio 10, 11 y 12", () => {
    const r = businessPeriodRange({ desde: "2026-11-10", hasta: "2026-11-12" }, 5);
    expect(iso(r)).toEqual({ from: "2026-11-10T10:00:00.000Z", to: "2026-11-13T10:00:00.000Z" });
    // Un solo día.
    expect(iso(businessPeriodRange({ desde: "2026-11-10", hasta: "2026-11-10" }, 5))).toEqual({
      from: "2026-11-10T10:00:00.000Z",
      to: "2026-11-11T10:00:00.000Z",
    });
  });

  it("corte 0: el día es el civil de Bogotá (medianoche a medianoche)", () => {
    expect(iso(taxPeriodRanges(NOV, 0).business)).toEqual({
      from: "2026-11-01T05:00:00.000Z",
      to: "2026-12-01T05:00:00.000Z",
    });
    // Una hora de corte inválida no rompe el reporte: se toma medianoche.
    expect(iso(taxPeriodRanges(NOV, 99).business)).toEqual(iso(taxPeriodRanges(NOV, 0).business));
    expect(iso(taxPeriodRanges(NOV, null).business)).toEqual(iso(taxPeriodRanges(NOV, 0).business));
  });

  it("notas crédito: su fecha fiscal (día civil de Bogotá) coincide con el rango `fiscal`", () => {
    const { fiscal } = taxPeriodRanges(NOV, 5);
    for (const t of ["2026-11-01T00:00", "2026-11-30T23:59", "2026-12-01T00:30"]) {
      const at = bogota(t);
      const day = creditNoteFiscalDate(at);
      expect(inRange(at, fiscal), t).toBe(day >= NOV.desde && day <= NOV.hasta);
    }
  });
});

describe("businessDayStartLabel", () => {
  it("con corte: la hora local de inicio del día; sin corte: null (no hace falta nota)", () => {
    expect(businessDayStartLabel(5, "es")).toMatch(/^5:00\s?a\.\s?m\.$/);
    expect(businessDayStartLabel(5, "en")).toMatch(/^5:00\sAM$/);
    expect(businessDayStartLabel(5, "pt")).toBe("05:00");
    expect(businessDayStartLabel(0, "es")).toBeNull();
    expect(businessDayStartLabel(null, "es")).toBeNull();
  });
});
