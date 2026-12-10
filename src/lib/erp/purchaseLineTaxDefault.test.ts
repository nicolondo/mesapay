import { describe, expect, it } from "vitest";
import { resolveLineTaxDefault, type LineTaxSources } from "./purchaseLineTaxDefault";

const sources = (s: Partial<LineTaxSources> = {}): LineTaxSources => ({
  ingredient: null, supplier: null, any: null, ...s,
});

describe("resolveLineTaxDefault — una sola regla de precedencia", () => {
  it("1.º manda lo definido en la ficha del insumo", () => {
    expect(resolveLineTaxDefault(sources({
      ingredient: { ivaPct: 19, inc: true },
      supplier: { ivaPct: 5, inc: false },
      any: { ivaPct: 0, inc: false },
    }))).toEqual({ choice: { ivaPct: 19, inc: true }, origin: "ingredient" });
  });

  it("«sin impuesto» definido a propósito también manda sobre el historial", () => {
    expect(resolveLineTaxDefault(sources({
      ingredient: { ivaPct: 0, inc: false },
      supplier: { ivaPct: 19, inc: false },
    }))).toEqual({ choice: { ivaPct: 0, inc: false }, origin: "ingredient" });
  });

  it("2.º la última compra RECIBIDA a ESE proveedor", () => {
    expect(resolveLineTaxDefault(sources({
      supplier: { ivaPct: 5, inc: false },
      any: { ivaPct: 19, inc: false },
    }))).toEqual({ choice: { ivaPct: 5, inc: false }, origin: "supplier" });
  });

  it("3.º la última compra RECIBIDA con cualquier proveedor", () => {
    expect(resolveLineTaxDefault(sources({
      any: { ivaPct: 19, inc: true },
    }))).toEqual({ choice: { ivaPct: 19, inc: true }, origin: "any" });
  });

  it("4.º sin nada: SIN IMPUESTO, nunca el de la línea anterior", () => {
    expect(resolveLineTaxDefault(sources())).toEqual({
      choice: { ivaPct: 0, inc: false }, origin: "none",
    });
  });

  it("un historial con IVA 0 recibido es un dato, no un hueco", () => {
    // Si se compró sin IVA, eso es lo que se propone (y no se baja de nivel).
    expect(resolveLineTaxDefault(sources({
      supplier: { ivaPct: 0, inc: false },
      any: { ivaPct: 19, inc: false },
    }))).toEqual({ choice: { ivaPct: 0, inc: false }, origin: "supplier" });
  });

  it("no inventa consumo: la marca viaja, el importe no", () => {
    // `inc` es un INDICADOR; el importe lo pone el operador o el historial
    // documental. Acá solo se comprueba que la marca se propaga tal cual.
    expect(resolveLineTaxDefault(sources({ ingredient: { ivaPct: 0, inc: true } })).choice)
      .toEqual({ ivaPct: 0, inc: true });
  });

  it("es determinista: la misma entrada da siempre lo mismo", () => {
    const s = sources({ supplier: { ivaPct: 5, inc: false }, any: { ivaPct: 19, inc: false } });
    expect(resolveLineTaxDefault(s)).toEqual(resolveLineTaxDefault(s));
  });
});
