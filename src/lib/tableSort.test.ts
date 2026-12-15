import { describe, expect, it } from "vitest";
import {
  compareDateIso,
  compareText,
  cycleTableSort,
  sortParamsSchema,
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

describe("sortParamsSchema", () => {
  const cols = ["date", "supplier"] as const;
  const schema = sortParamsSchema(cols, null);
  it("columna desconocida → default sin lanzar", () => {
    expect(schema.parse({ sort: "hack", dir: "asc" })).toBeNull();
  });
  it("columna válida sin dir → asc", () => {
    expect(schema.parse({ sort: "date" })).toEqual({ column: "date", dir: "asc" });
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