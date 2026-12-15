import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildDimensionFilterRows } from "@/lib/salesAnalysis/dimensionFilterRows";
import { FilterOptionList } from "./SearchableDimensionFilter";

// Revisión: la lista mezclaba <label> con casillas enfocables dentro de
// role="option" (un clic dejaba el foco en la casilla y las flechas dejaban
// de funcionar) y las subcategorías heredadas entraban con Tab.
const categories = [
  { value: "parent", label: "Bebidas", parentId: null },
  { value: "child", label: "Jugos", parentId: "parent" },
  { value: "other", label: "Postres", parentId: null },
];

function render(draft: string[], query = "", choices = categories, activeIndex: number | null = null) {
  const rows = buildDimensionFilterRows({ choices, draft, query, hierarchical: true, allLabel: "Todas" });
  const html = renderToStaticMarkup(createElement(FilterOptionList, {
    rows, draft, allLabel: "Todas", outsideLabel: "Fuera de la categoría elegida", labelledBy: "lbl",
    activeIndex, onToggle: () => {}, onFocusRow: () => {},
  }));
  const options = html.match(/<div role="option"[^>]*>/g) ?? [];
  return { rows, html, options };
}

describe("lista del selector: listbox multiselección válido", () => {
  it("cada fila es role=option; la casilla es sólo visual y nunca recibe foco", () => {
    const { rows, html, options } = render(["other"]);
    expect(html).toContain('role="listbox"');
    expect(html).toContain('aria-multiselectable="true"');
    expect(options).toHaveLength(rows.length);
    expect(html).not.toContain("<label");
    const inputs = html.match(/<input[^>]*>/g) ?? [];
    expect(inputs).toHaveLength(rows.length);
    for (const input of inputs) {
      expect(input).toContain('tabindex="-1"');
      expect(input).toContain('aria-hidden="true"');
      expect(input).toContain("pointer-events-none");
    }
    expect(options.find((o) => o.includes('data-row-index="3"'))).toContain('aria-selected="true"');
  });

  it("un solo punto de tabulación; las subcategorías heredadas no se enfocan", () => {
    const { options } = render(["parent"]);
    expect(options.filter((o) => o.includes('tabindex="0"'))).toHaveLength(1);
    const child = options.find((o) => o.includes('data-row-index="2"'))!;
    expect(child).toContain('aria-disabled="true"');
    expect(child).toContain('aria-selected="true"');
    expect(child).not.toContain("tabindex");
    // El punto de tabulación sigue a la última fila enfocada si es seleccionable.
    const moved = render(["parent"], "", categories, 3).options;
    expect(moved.find((o) => o.includes('data-row-index="3"'))).toContain('tabindex="0"');
    expect(render(["parent"], "", categories, 2).options.find((o) => o.includes('data-row-index="0"'))).toContain('tabindex="0"');
  });

  it("el padre que sólo da contexto a una búsqueda no se enfoca ni se marca", () => {
    const { options } = render([], "jug");
    const parent = options[0]!;
    expect(parent).toContain('aria-disabled="true"');
    expect(parent).toContain('aria-selected="false"');
  });

  it("un producto elegido fuera de la categoría se ve marcado y se puede quitar", () => {
    const products = [{ value: "p1", label: "Bandeja paisa", parentId: null, outside: true }];
    const rows = buildDimensionFilterRows({ choices: products, draft: ["p1"], query: "", hierarchical: false, allLabel: "Todos" });
    const html = renderToStaticMarkup(createElement(FilterOptionList, {
      rows, draft: ["p1"], allLabel: "Todos", outsideLabel: "Fuera de la categoría elegida", labelledBy: "lbl",
      activeIndex: null, onToggle: () => {}, onFocusRow: () => {},
    }));
    expect(html).toContain("Bandeja paisa");
    expect(html).toContain("Fuera de la categoría elegida");
    const row = html.match(/<div role="option"[^>]*data-row-index="1"[^>]*>/)![0];
    expect(row).toContain('aria-selected="true"');
    expect(row).not.toContain("aria-disabled");
  });
});
