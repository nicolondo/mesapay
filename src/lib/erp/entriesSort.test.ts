// Orden del libro de comprobantes: lectura tolerante de la URL, orden por
// columna con desempate total, «Origen» por etiqueta y cursor opaco.
import { describe, expect, it } from "vitest";
import {
  decodeOffsetCursor,
  defaultEntryCompare,
  encodeOffsetCursor,
  parseEntrySort,
  sortEntryRows,
  type EntrySortRow,
} from "./entriesSort";

const row = (id: string, over: Partial<EntrySortRow> = {}): EntrySortRow => ({
  id,
  date: new Date("2026-11-10T12:00:00Z"),
  voucherNumber: null,
  thirdPartyName: null,
  memo: null,
  source: "manual",
  totalCents: 0,
  createdAt: new Date("2026-11-10T12:00:00Z"),
  ...over,
});

describe("parseEntrySort (B1)", () => {
  it("dir inválida o vacía no lanza: asc", () => {
    expect(parseEntrySort(new URLSearchParams("sort=total&dir=invalid"))).toEqual({ column: "total", dir: "asc" });
    expect(parseEntrySort(new URLSearchParams("sort=total&dir="))).toEqual({ column: "total", dir: "asc" });
  });
  it("columna desconocida o vacía → orden del libro", () => {
    expect(parseEntrySort(new URLSearchParams("sort=hack&dir=desc"))).toBeNull();
    expect(parseEntrySort(new URLSearchParams("sort=&dir=desc"))).toBeNull();
  });
});

describe("sortEntryRows", () => {
  it("total con empates: desempata con el orden del libro, idéntico en cada llamada", () => {
    const rows = [
      row("a", { totalCents: 50_000_00, date: new Date("2026-11-01T12:00:00Z") }),
      row("b", { totalCents: 50_000_00, date: new Date("2026-11-03T12:00:00Z") }),
      row("c", { totalCents: 12_000_00 }),
      row("d", { totalCents: 50_000_00, date: new Date("2026-11-03T12:00:00Z"), voucherNumber: 7 }),
    ];
    const desc = sortEntryRows(rows, { column: "total", dir: "desc" }).map((r) => r.id);
    expect(desc).toEqual(["d", "b", "a", "c"]);
    expect(sortEntryRows([...rows].reverse(), { column: "total", dir: "desc" }).map((r) => r.id)).toEqual(desc);
  });

  it("«Origen» se ordena por la etiqueta que ve el operador (I4)", () => {
    const rows = [row("venta", { source: "sale" }), row("gasto", { source: "expense" }), row("man", { source: "manual" })];
    const labels: Record<string, string> = { sale: "Ventas", expense: "Gastos", manual: "Asiento manual" };
    const sorted = sortEntryRows(rows, { column: "source", dir: "asc" }, { sourceLabel: (s) => labels[s]!, locale: "es" });
    expect(sorted.map((r) => r.id)).toEqual(["man", "gasto", "venta"]);
    // Por la clave interna habría salido expense, manual, sale.
    expect(sortEntryRows(rows, { column: "source", dir: "asc" }).map((r) => r.id)).toEqual(["gasto", "man", "venta"]);
  });

  it("tercero con tildes en el idioma activo; vacíos al final", () => {
    const rows = [row("1", { thirdPartyName: "Óptica" }), row("2", { thirdPartyName: null }), row("3", { thirdPartyName: "obras" })];
    expect(sortEntryRows(rows, { column: "thirdParty", dir: "asc" }, { locale: "es" }).map((r) => r.id)).toEqual(["3", "1", "2"]);
  });

  it("el orden del libro (desempate) es total y no depende de la entrada", () => {
    const a = row("x", { voucherNumber: null });
    const b = row("y", { voucherNumber: 3 });
    expect(defaultEntryCompare(a, b)).toBeGreaterThan(0);
    expect(defaultEntryCompare(row("p"), row("q"))).not.toBe(0);
  });
});

describe("cursor de desplazamiento (I2)", () => {
  it("ida y vuelta; cualquier otra cosa es la primera tanda", () => {
    expect(decodeOffsetCursor(encodeOffsetCursor(150))).toBe(150);
    for (const bad of [null, "", "150", "o:", "o:-1", "o:1.5", "o:abc", "eyJkYXRlIjoi"]) {
      expect(decodeOffsetCursor(bad)).toBeNull();
    }
  });
});
