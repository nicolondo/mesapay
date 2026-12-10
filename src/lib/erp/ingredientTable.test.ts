import { describe, expect, it } from "vitest";
import {
  INGREDIENT_SORT_COLUMNS,
  ingredientsCsv,
  nextIngredientSort,
  sortIngredientRows,
  type IngredientSort,
  type IngredientTableRow,
} from "./ingredientTable";

const row = (p: Partial<IngredientTableRow> & { id: string; name: string }): IngredientTableRow => ({
  category: null,
  measureKind: "mass",
  active: true,
  trackInventory: true,
  sku: null,
  barcode: null,
  costPerBase: null,
  suppliers: 0,
  tax: null,
  ...p,
});

const rows = [
  row({ id: "1", name: "Zanahoria", category: "Verduras", costPerBase: 3, suppliers: 2, tax: { choice: { ivaPct: 19, inc: false }, origin: "ingredient" } }),
  row({ id: "2", name: "arroz", category: "Granos", costPerBase: 1, suppliers: 0, tax: { choice: { ivaPct: 0, inc: false }, origin: "history" } }),
  row({ id: "3", name: "Ñame", category: null, measureKind: "count", costPerBase: null, suppliers: 1, active: false }),
  row({ id: "4", name: "Aceite", category: "Granos", measureKind: "volume", costPerBase: 2, suppliers: 5, tax: { choice: { ivaPct: 5, inc: true }, origin: "ingredient" } }),
];
const order = (sort: IngredientSort) => sortIngredientRows(rows, sort).map((r) => r.id);

describe("sortIngredientRows", () => {
  it("por nombre, sin distinguir mayúsculas ni acentos del idioma", () => {
    expect(order({ column: "name", dir: "asc" })).toEqual(["4", "2", "3", "1"]);
    expect(order({ column: "name", dir: "desc" })).toEqual(["1", "3", "2", "4"]);
  });

  it("los que no tienen valor van SIEMPRE al final, suba o baje el orden", () => {
    expect(order({ column: "cost", dir: "asc" })).toEqual(["2", "4", "1", "3"]);
    expect(order({ column: "cost", dir: "desc" })).toEqual(["1", "4", "2", "3"]);
    expect(order({ column: "category", dir: "asc" })).toEqual(["4", "2", "1", "3"]);
    expect(order({ column: "category", dir: "desc" })).toEqual(["1", "4", "2", "3"]);
  });

  it("empates: desempata por nombre, así el orden es estable y predecible", () => {
    // "Granos" empatado: «Aceite» antes que «arroz», alfabético del idioma.
    expect(order({ column: "category", dir: "asc" }).slice(0, 2)).toEqual(["4", "2"]);
    expect(order({ column: "category", dir: "desc" }).slice(1, 3)).toEqual(["4", "2"]);
  });

  it("por impuesto: sin impuesto, tarifas, luego las de consumo; «sin definir» al final", () => {
    expect(order({ column: "tax", dir: "asc" })).toEqual(["2", "1", "4", "3"]);
  });

  it("por proveedores y por estado", () => {
    expect(order({ column: "suppliers", dir: "desc" })).toEqual(["4", "1", "3", "2"]);
    expect(order({ column: "status", dir: "asc" })).toEqual(["4", "2", "1", "3"]);
  });

  it("no modifica la lista que recibe", () => {
    const copy = [...rows];
    sortIngredientRows(rows, { column: "cost", dir: "desc" });
    expect(rows).toEqual(copy);
  });

  it("todas las columnas anunciadas como ordenables lo son de verdad", () => {
    for (const column of INGREDIENT_SORT_COLUMNS) {
      expect(sortIngredientRows(rows, { column, dir: "asc" })).toHaveLength(rows.length);
    }
  });
});

describe("nextIngredientSort", () => {
  it("una columna nueva arranca ascendente; la misma alterna", () => {
    expect(nextIngredientSort({ column: "name", dir: "asc" }, "cost")).toEqual({ column: "cost", dir: "asc" });
    expect(nextIngredientSort({ column: "cost", dir: "asc" }, "cost")).toEqual({ column: "cost", dir: "desc" });
    expect(nextIngredientSort({ column: "cost", dir: "desc" }, "cost")).toEqual({ column: "cost", dir: "asc" });
  });
});

describe("ingredientsCsv", () => {
  const labels = {
    headers: ["Insumo", "Código", "Categoría", "Unidad", "Impuesto", "Costo", "Proveedores", "Estado"],
    tax: () => "IVA 19%",
    measure: () => "Peso (g)",
    status: () => "Activo",
  };

  it("saca una fila por insumo, en el orden que se está viendo", () => {
    const csv = ingredientsCsv([rows[0], rows[1]], labels);
    const lines = csv.split("\r\n");
    expect(lines[0]).toContain("Insumo");
    expect(lines[1]).toContain("Zanahoria");
    expect(lines[2]).toContain("arroz");
    expect(lines).toHaveLength(3);
  });

  it("escribe el costo con la convención del CSV del proyecto (coma decimal)", () => {
    // 3 centavos por gramo ⇒ 3.000 centavos ($ 30,00) por kg.
    expect(ingredientsCsv([rows[0]], labels)).toContain(";30,00;");
  });

  it("un costo desconocido queda vacío, no en cero", () => {
    const cells = ingredientsCsv([rows[2]], labels).split("\r\n")[1].split(";");
    expect(cells[5]).toBe("");
  });

  it("neutraliza una celda que una hoja de cálculo ejecutaría como fórmula", () => {
    const csv = ingredientsCsv([row({ id: "x", name: "=1+1" })], labels);
    expect(csv).toContain("'=1+1");
  });
});
