import { describe, expect, it } from "vitest";
import {
  buildDimensionFilterRows,
  countFilterResults,
  focusedRowIndex,
  selectionSummary,
  toggleDraft,
  type FilterRow,
} from "./dimensionFilterRows";

type OptionRow = { kind: "option"; choice: import("./dimensionFilterRows").DimensionChoice; inherited: boolean; contextOnly: boolean };

function optionRows(rows: FilterRow[]): OptionRow[] {
  return rows.filter((r) => r.kind === "option") as OptionRow[];
}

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
    expect(optionRows(rows).map((r) => r.choice.label)).toEqual(["Café Americano"]);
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

describe("seleccionados aplicados arriba (sin búsqueda)", () => {
  const products = [
    { value: "a", label: "Arroz", parentId: null },
    { value: "m", label: "Mango", parentId: null },
    { value: "z", label: "Zanahoria", parentId: null },
  ];
  const base = { choices: products, query: "", hierarchical: false, allLabel: "Todos" as const };

  it("sin selección mantiene el orden alfabético", () => {
    const rows = buildDimensionFilterRows({ ...base, draft: [], applied: [] });
    expect(rows.map((r) => r.kind)).toEqual(["all", "option", "option", "option"]);
    expect(optionRows(rows).map((r) => r.choice.value)).toEqual(["a", "m", "z"]);
  });

  it("dos aplicados en medio suben tras «Todos», sin duplicar", () => {
    const rows = buildDimensionFilterRows({ ...base, draft: ["m", "z"], applied: ["m", "z"] });
    expect(rows.map((r) => r.kind)).toEqual(["all", "option", "option", "separator", "option"]);
    expect(optionRows(rows).map((r) => r.choice.value)).toEqual(["m", "z", "a"]);
  });

  it("el borrador con más marcas no reordena hasta aplicar", () => {
    const rows = buildDimensionFilterRows({ ...base, draft: ["a", "m", "z"], applied: ["m", "z"] });
    expect(optionRows(rows).map((r) => r.choice.value)).toEqual(["m", "z", "a"]);
  });

  it("desmarcar en el borrador mantiene la fila arriba", () => {
    const rows = buildDimensionFilterRows({ ...base, draft: ["m"], applied: ["m", "z"] });
    expect(optionRows(rows).map((r) => r.choice.value)).toEqual(["m", "z", "a"]);
  });

  it("padre aplicado sube con hijas heredadas; hija sola sólo sube la hija", () => {
    const categories = [
      { value: "parent", label: "Bebidas", parentId: null },
      { value: "child", label: "Bebidas › Jugos", parentId: "parent" },
      { value: "other", label: "Postres", parentId: null },
    ];
    const withParent = buildDimensionFilterRows({
      choices: categories,
      draft: ["parent"],
      applied: ["parent"],
      query: "",
      hierarchical: true,
      allLabel: "Todas",
    });
    const opts = optionRows(withParent);
    expect(opts.map((r) => r.choice.value)).toEqual(["parent", "child", "other"]);
    expect(opts.find((o) => o.choice.value === "child")?.inherited).toBe(true);

    const withChild = buildDimensionFilterRows({
      choices: categories,
      draft: ["child"],
      applied: ["child"],
      query: "",
      hierarchical: true,
      allLabel: "Todas",
    });
    const sep = withChild.findIndex((r) => r.kind === "separator");
    const pinned = optionRows(withChild.slice(0, sep));
    const below = optionRows(withChild.slice(sep + 1));
    expect(pinned.map((r) => r.choice.value)).toEqual(["child"]);
    expect(pinned.every((o) => !o.contextOnly)).toBe(true);
    expect(below.some((o) => o.choice.value === "parent" && !o.contextOnly)).toBe(true);
    expect(below.map((r) => r.choice.label)).toEqual(["Bebidas", "Postres"]);
    expect(withChild.some((r) => r.kind === "separator")).toBe(true);
  });

  it("hija aplicada sola: el padre sigue seleccionable abajo; padre aplicado no repite hijas abajo", () => {
    const tree = [
      { value: "bebidas", label: "Bebidas", parentId: null },
      { value: "sub-jugos", label: "Bebidas › Sub jugos", parentId: "bebidas" },
      { value: "sub-gaseosas", label: "Bebidas › Sub gaseosas", parentId: "bebidas" },
      { value: "comidas", label: "Comidas", parentId: null },
    ];
    const childAlone = buildDimensionFilterRows({
      choices: tree,
      draft: ["sub-jugos"],
      applied: ["sub-jugos"],
      query: "",
      hierarchical: true,
      allLabel: "Todas",
    });
    const sep1 = childAlone.findIndex((r) => r.kind === "separator");
    const pinnedAlone = optionRows(childAlone.slice(0, sep1));
    expect(pinnedAlone.map((r) => r.choice.value)).toEqual(["sub-jugos"]);
    const below = childAlone.slice(sep1 + 1);
    expect(below.some((r) => r.kind === "option" && r.choice.value === "bebidas" && !r.contextOnly)).toBe(true);
    expect(below.filter((r) => r.kind === "option" && r.choice.value === "sub-jugos")).toHaveLength(0);
    const keyboardSelectable = (row: FilterRow) =>
      row.kind !== "separator" && (row.kind !== "option" || (!row.inherited && !row.contextOnly));
    const selectableBelow = childAlone.slice(sep1 + 1).filter(keyboardSelectable);
    expect(selectableBelow.some((r) => r.kind === "option" && r.choice.value === "bebidas")).toBe(true);

    const parentApplied = buildDimensionFilterRows({
      choices: tree,
      draft: ["bebidas"],
      applied: ["bebidas"],
      query: "",
      hierarchical: true,
      allLabel: "Todas",
    });
    const sep2 = parentApplied.findIndex((r) => r.kind === "separator");
    const belowParent = parentApplied.slice(sep2 + 1);
    const belowParentOpts = optionRows(belowParent);
    expect(belowParentOpts.some((r) => r.choice.value === "sub-jugos")).toBe(false);
    expect(belowParentOpts.some((r) => r.choice.value === "bebidas")).toBe(false);

    const twoBranches = [
      { value: "bebidas", label: "Bebidas", parentId: null },
      { value: "sub-jugos", label: "Bebidas › Sub jugos", parentId: "bebidas" },
      { value: "postres", label: "Postres", parentId: null },
      { value: "sub-tortas", label: "Postres › Sub tortas", parentId: "postres" },
    ];
    const twoKids = buildDimensionFilterRows({
      choices: twoBranches,
      draft: ["sub-jugos", "sub-tortas"],
      applied: ["sub-jugos", "sub-tortas"],
      query: "",
      hierarchical: true,
      allLabel: "Todas",
    });
    const sep3 = twoKids.findIndex((r) => r.kind === "separator");
    const pinnedOpts = optionRows(twoKids.slice(0, sep3));
    expect(pinnedOpts.map((r) => r.choice.value)).toEqual(["sub-jugos", "sub-tortas"]);
    const belowTwo = optionRows(twoKids.slice(sep3 + 1));
    expect(belowTwo.every((o) => !["sub-jugos", "sub-tortas"].includes(o.choice.value))).toBe(true);
    expect(toggleDraft(["sub-jugos"], twoBranches[0]!, twoBranches, { hierarchical: true, max: 64 }).draft).toEqual(["bebidas"]);
  });

  it("con búsqueda sigue mostrando seleccionados ocultos como antes", () => {
    const rows = buildDimensionFilterRows({
      ...base,
      draft: ["z"],
      applied: ["z"],
      query: "cafe",
      hierarchical: false,
      allLabel: "Todos",
    });
    expect(rows.some((r) => r.kind === "selected-hidden" && r.choice.value === "z")).toBe(true);
    expect(rows.some((r) => r.kind === "separator")).toBe(false);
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
    expect(optionRows(rows).filter((r) => r.choice.value === "parent")).toHaveLength(1);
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
