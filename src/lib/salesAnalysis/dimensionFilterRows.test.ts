import { describe, expect, it } from "vitest";
import { buildDimensionFilterRows, countFilterResults, focusedRowIndex, selectionSummary, toggleDraft } from "./dimensionFilterRows";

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
describe("revisión del selector", () => {
  const categories = [
    { value: "parent", label: "Bebidas", parentId: null },
    { value: "child", label: "Jugos", parentId: "parent" },
  ];

  it("el botón nunca dice «Todos» con algo seleccionado", () => {
    const labels = { all: "Todos", count: (n: number) => `${n} productos` };
    expect(selectionSummary([], [], labels)).toBe("Todos");
    expect(selectionSummary([{ value: "p1", label: "Café", parentId: null }], ["p1"], labels)).toBe("Café");
    // Un id que no está entre las opciones se cuenta, no se oculta.
    expect(selectionSummary([], ["p1"], labels)).toBe("1 productos");
    expect(selectionSummary([], ["p1", "p2"], labels)).toBe("2 productos");
  });

  it("padre seleccionado y búsqueda de su hija: el padre sale una vez y no cuenta como resultado", () => {
    const rows = buildDimensionFilterRows({ choices: categories, draft: ["parent"], query: "jug", hierarchical: true, allLabel: "Todas" });
    expect(rows.filter((r) => r.choice.value === "parent")).toHaveLength(1);
    expect(rows.some((r) => r.kind === "selected-hidden")).toBe(false);
    expect(countFilterResults(rows)).toBe(1);
  });

  it("tope de ids: no se añade el 65.º y se avisa; quitar siempre se puede", () => {
    const choices = Array.from({ length: 70 }, (_, i) => ({ value: `p${i}`, label: `P${i}`, parentId: null }));
    const full = choices.slice(0, 64).map((c) => c.value);
    expect(toggleDraft(full, choices[65]!, choices, { hierarchical: false, max: 64 })).toEqual({ draft: full, limited: true });
    expect(toggleDraft(full, choices[0]!, choices, { hierarchical: false, max: 64 }).draft).toHaveLength(63);
    // Marcar el padre quita la hija (ya incluida) y no cuenta doble.
    expect(toggleDraft(["child"], categories[0]!, categories, { hierarchical: true, max: 64 }).draft).toEqual(["parent"]);
  });

  it("la fila enfocada se encuentra aunque el foco esté en un elemento interior (clic con el ratón)", () => {
    const inner = { tag: "input" };
    const row = (children: unknown[]) => ({ contains: (o: unknown) => children.includes(o) });
    const rows = [row([]), row([inner]), row([])];
    expect(focusedRowIndex(rows, rows[2])).toBe(2);
    expect(focusedRowIndex(rows, inner)).toBe(1);
    expect(focusedRowIndex(rows, { tag: "body" })).toBe(-1);
    expect(focusedRowIndex(rows, null)).toBe(-1);
  });
});
