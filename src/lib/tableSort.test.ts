import { describe, expect, it } from "vitest";
import {
  compareDateIso,
  compareText,
  cycleTableSort,
  dateKey,
  parseSortParams,
  sortFromSearchParams,
  stableSortRows,
  type TableSort,
} from "./tableSort";

describe("compareText", () => {
  it("ignora tildes y mayúsculas (es)", () => {
    expect(compareText("árbol", "Arbol", "es")).toBe(0);
    expect(compareText("beta", "Alpha", "es")).toBeGreaterThan(0);
  });
});

describe("compareDateIso", () => {
  it("ordena por instante", () => {
    expect(compareDateIso("2026-01-02", "2026-01-01")).toBeGreaterThan(0);
  });
});

describe("cycleTableSort", () => {
  type C = "a" | "b";
  it("tres estados: asc → desc → default", () => {
    let s: TableSort<C> = null;
    s = cycleTableSort(s, "a");
    expect(s).toEqual({ column: "a", dir: "asc" });
    s = cycleTableSort(s, "a");
    expect(s).toEqual({ column: "a", dir: "desc" });
    s = cycleTableSort(s, "a");
    expect(s).toBeNull();
  });
  it("cambiar de columna reinicia en asc", () => {
    const s: TableSort<C> = { column: "a", dir: "desc" };
    expect(cycleTableSort(s, "b")).toEqual({ column: "b", dir: "asc" });
  });
});

describe("parseSortParams (B1: nunca lanza)", () => {
  const cols = ["date", "supplier"] as const;
  const parse = (raw: { sort?: unknown; dir?: unknown }) => parseSortParams(cols, null, raw);
  it("columna desconocida, vacía o de otro tipo → orden por defecto", () => {
    expect(parse({ sort: "hack", dir: "asc" })).toBeNull();
    expect(parse({ sort: "", dir: "desc" })).toBeNull();
    expect(parse({ sort: ["date"], dir: "desc" })).toBeNull();
    expect(parse({})).toBeNull();
  });
  it("dir inválida, vacía o ausente → asc; «desc» sin importar mayúsculas", () => {
    for (const dir of ["invalid", "UP", "", undefined, null, 5]) {
      expect(parse({ sort: "date", dir })).toEqual({ column: "date", dir: "asc" });
    }
    expect(parse({ sort: "date", dir: "DESC" })).toEqual({ column: "date", dir: "desc" });
  });
  it("desde URLSearchParams, con basura incluida", () => {
    expect(sortFromSearchParams(cols, null, new URLSearchParams("sort=date&dir="))).toEqual({ column: "date", dir: "asc" });
    expect(sortFromSearchParams(cols, null, new URLSearchParams("sort=%00&dir=%%"))).toBeNull();
  });
});

describe("compareText con el idioma activo (I4)", () => {
  it("usa el idioma pedido: en sueco «ä» va después de «z», en español no", () => {
    expect(compareText("ärm", "zeta", "sv")).toBeGreaterThan(0);
    expect(compareText("ärm", "zeta", "es")).toBeLessThan(0);
  });
  it("stableSortRows pasa el idioma al comparar texto", () => {
    const rows = [{ id: "1", s: "zeta" }, { id: "2", s: "ärm" }];
    const by = (locale: string) =>
      stableSortRows(rows, { column: "s", dir: "asc" }, (r) => r.s, () => 0, () => 0, { locale }).map((r) => r.id);
    expect(by("es")).toEqual(["2", "1"]);
    expect(by("sv")).toEqual(["1", "2"]);
  });
});

describe("dateKey (I4: fechas como fechas)", () => {
  it("compara instantes, no texto", () => {
    // Como texto «…T05:00:00-05:00» va ANTES que «…T09:00:00Z», pero es después (10:00 UTC).
    const a = dateKey("2026-12-01T05:00:00-05:00")!;
    const b = dateKey("2026-12-01T09:00:00Z")!;
    expect(a).toBeGreaterThan(b);
    expect(dateKey("no-es-fecha")).toBeNull();
    expect(dateKey(new Date("2026-01-02T00:00:00Z"))).toBe(Date.UTC(2026, 0, 2));
  });
});

describe("stableSortRows", () => {
  type Row = { id: string; n: number | null; label: string };
  const rows: Row[] = [
    { id: "b", n: 2, label: "b" },
    { id: "a", n: null, label: "a" },
    { id: "c", n: 2, label: "c" },
    { id: "d", n: 1, label: "d" },
  ];
  const defaultCmp = (a: Row, b: Row) => a.id.localeCompare(b.id);
  const keyOf = (r: Row, col: string) => (col === "n" ? r.n : r.label);

  it("vacíos al final en ascendente y descendente", () => {
    const asc = stableSortRows(rows, { column: "n", dir: "asc" }, keyOf, defaultCmp, defaultCmp);
    expect(asc.map((r) => r.id)).toEqual(["d", "b", "c", "a"]);
    const desc = stableSortRows(rows, { column: "n", dir: "desc" }, keyOf, defaultCmp, defaultCmp);
    expect(desc.map((r) => r.id)[0]).toBe("b");
    expect(desc.map((r) => r.id).at(-1)).toBe("a");
  });

  it("empate estable por tieBreak", () => {
    const sorted = stableSortRows(rows, { column: "n", dir: "asc" }, keyOf, defaultCmp, defaultCmp);
    expect(sorted.filter((r) => r.n === 2).map((r) => r.id)).toEqual(["b", "c"]);
  });

  it("defaultCompare sin sort activo", () => {
    expect(stableSortRows(rows, null, keyOf, defaultCmp, defaultCmp).map((r) => r.id)).toEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
  });
});