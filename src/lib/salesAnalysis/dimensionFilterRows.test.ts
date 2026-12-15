import { describe, expect, it } from "vitest";
import { buildDimensionFilterRows, countFilterResults } from "./dimensionFilterRows";

describe("filas del selector con búsqueda", () => {
  const products = [
    { value: "p1", label: "Café Americano", parentId: null },
    { value: "p2", label: "Limonada", parentId: null },
  ];

  it("filtra productos sin tildes", () => {
    const rows = buildDimensionFilterRows({
      choices: products,
      draft: [],
      query: "cafe",
      hierarchical: false,
      allLabel: "Todos",
    });
    expect(rows.filter((r) => r.kind === "option").map((r) => r.choice.label)).toEqual(["Café Americano"]);
  });

  it("mantiene seleccionados aunque no coincidan", () => {
    const rows = buildDimensionFilterRows({
      choices: products,
      draft: ["p2"],
      query: "cafe",
      hierarchical: false,
      allLabel: "Todos",
    });
    expect(rows.some((r) => r.kind === "selected-hidden" && r.choice.value === "p2")).toBe(true);
  });

  it("categoría hija buscada incluye al padre como contexto", () => {
    const categories = [
      { value: "parent", label: "Bebidas", parentId: null },
      { value: "child", label: "Jugos", parentId: "parent" },
    ];
    const rows = buildDimensionFilterRows({
      choices: categories,
      draft: [],
      query: "jug",
      hierarchical: true,
      allLabel: "Todas",
    });
    const options = rows.filter((r) => r.kind === "option");
    expect(options.map((r) => ("choice" in r ? r.choice.label : ""))).toEqual(["Bebidas", "Jugos"]);
    expect("contextOnly" in options[0]! && options[0].contextOnly).toBe(true);
  });

  it("sin resultados", () => {
    const rows = buildDimensionFilterRows({
      choices: products,
      draft: [],
      query: "zzz",
      hierarchical: false,
      allLabel: "Todos",
    });
    expect(countFilterResults(rows)).toBe(0);
  });
});