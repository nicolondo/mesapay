// Encabezados ordenables, renderizados de verdad (con los textos del
// catálogo): alineación sin clases en conflicto (B3), ARIA válida (I5) y
// selector del celular con solo las columnas dadas y su rótulo (I1).
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SortableTh } from "./SortableTh";
import * as Headers from "./SortableTh";
import { MobileTableSort } from "./MobileTableSort";

const messages = JSON.parse(readFileSync("messages/es.json", "utf8"));
// Firma laxa: el hijo va como argumento de createElement (regla react/no-children-prop).
const Provider = NextIntlClientProvider as unknown as (props: Record<string, unknown>) => ReactElement;
const render = (el: ReactElement) =>
  renderToStaticMarkup(createElement(Provider, { locale: "es", messages, timeZone: "America/Bogota" }, el));
const noop = () => {};

const buttonClass = (html: string) => html.match(/<button[^>]*class="([^"]*)"/)?.[1] ?? "";

describe("SortableTh (B3)", () => {
  it("a la derecha: solo `justify-end` (nada que lo pise) y `aria-sort` en el <th>", () => {
    const html = render(
      createElement("table", null, createElement("thead", null, createElement("tr", null,
        createElement(SortableTh<"total">, { column: "total", label: "Total", sort: { column: "total", dir: "desc" }, onSort: noop, align: "right" })))),
    );
    const cls = buttonClass(html).split(/\s+/);
    expect(cls).toContain("justify-end");
    expect(cls.filter((c) => c.startsWith("justify-"))).toEqual(["justify-end"]);
    expect(html).toMatch(/<th[^>]*aria-sort="descending"/);
    expect(html).toMatch(/<th[^>]*class="text-right/);
  });

  it("la flecha no ocupa ancho: va en posición absoluta junto al rótulo", () => {
    const html = render(
      createElement("table", null, createElement("thead", null, createElement("tr", null,
        createElement(SortableTh<"a">, { column: "a", label: "Ventas", sort: null, onSort: noop, align: "right" })))),
    );
    expect(html).toMatch(/<span aria-hidden="true" class="absolute [^"]*right-full/);
  });
});

describe("encabezados de listas que no son tablas (I5)", () => {
  it("sin `columnheader` ni `aria-sort` huérfanos; el nombre dice el estado", () => {
    const SortHeaderButton = (Headers as Record<string, unknown>).SortHeaderButton as
      | ((p: Record<string, unknown>) => ReactElement)
      | undefined;
    expect(SortHeaderButton).toBeTypeOf("function");
    const html = render(
      createElement(SortHeaderButton!, { column: "total", label: "Total a pagar", sort: { column: "total", dir: "asc" }, onSort: noop, align: "right" }),
    );
    expect(html).not.toContain("columnheader");
    expect(html).not.toContain("aria-sort");
    expect(html).toContain('aria-label="Total a pagar: orden ascendente. Pulsa para descendente"');
    expect(buttonClass(html).split(/\s+/).filter((c) => c.startsWith("justify-"))).toEqual(["justify-end"]);
  });
});

describe("MobileTableSort (I1)", () => {
  it("ofrece solo las columnas dadas, rótulo asociado y dirección visible", () => {
    const html = render(
      createElement(MobileTableSort<"category" | "sales">, {
        sort: { column: "sales", dir: "desc" },
        columns: [{ key: "category", label: "Categoría" }, { key: "sales", label: "Ventas" }],
        onSortChange: noop,
      }),
    );
    const options = [...html.matchAll(/<option[^>]*>([^<]*)<\/option>/g)].map((m) => m[1]);
    expect(options).toEqual(["Orden por defecto", "Categoría", "Ventas"]);
    expect(html).toMatch(/role="group" aria-labelledby="[^"]+-label"/);
    expect(html).toMatch(/<label id="[^"]+-label" for="[^"]+-select"/);
    expect(html).toContain("Descendente");
    // Selector a todo el ancho que queda; el botón de dirección es un cuadrado fijo.
    expect(html).toMatch(/<select[^>]*class="[^"]*flex-1/);
    expect(html).toMatch(/<button[^>]*class="[^"]*w-11/);
  });
});
