import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Hint } from "./Hint";

const button = (describedBy: string) => createElement("button", { type: "button", "aria-describedby": describedBy }, "Excluir");
const render = (placement?: "top" | "bottom") => {
  // Hint recibe una función como hijo: se renderiza dentro de un componente propio.
  function Example() { return Hint({ text: "Deja de guardar este chat en MESAPAY.", placement, children: button }); }
  return renderToStaticMarkup(createElement(Example));
};

describe("explicación de un botón (Hint)", () => {
  it("el texto está presente y asociado al botón por aria-describedby", () => {
    const html = render();
    const describedBy = html.match(/<button[^>]*aria-describedby="([^"]+)"/)?.[1];
    expect(describedBy).toBeTruthy();
    const start = html.indexOf(`<span id="${describedBy}" role="tooltip"`);
    expect(start).toBeGreaterThan(-1);
    const tooltip = html.slice(start).match(/^<span[^>]*>([^<]*)<\/span>/)?.[1];
    expect(tooltip).toBe("Deja de guardar este chat en MESAPAY.");
  });
  it("cerrada al cargar (sólo se abre con hover o foco), debajo por defecto y encima si se pide", () => {
    expect(render()).toMatch(/class="wa-hint wa-hint--bottom"/);
    expect(render("top")).toMatch(/class="wa-hint wa-hint--top"/);
    expect(render()).not.toContain("is-open");
  });
});
