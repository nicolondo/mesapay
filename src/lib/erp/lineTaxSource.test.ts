import { describe, expect, it } from "vitest";
import { taxIsRecalculable } from "./lineTaxSource";

describe("taxIsRecalculable", () => {
  it("lo SUGERIDO se recalcula", () => {
    expect(taxIsRecalculable("suggested")).toBe(true);
    // Sin marca, una línea nueva de la pantalla también es sugerida.
    expect(taxIsRecalculable(undefined)).toBe(true);
  });

  it("lo que eligió el operador y lo que trae el documento, nunca", () => {
    expect(taxIsRecalculable("edited")).toBe(false);
    expect(taxIsRecalculable("document")).toBe(false);
  });
});
