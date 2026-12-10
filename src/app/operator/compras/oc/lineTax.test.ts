import { describe, expect, it } from "vitest";
import { SUGGESTED_TAX, deriveLineTax, editLineTax, type LineTax } from "./lineTax";

const MAPA = { arroz: "iva:5", aceite: "iva:19+inc", gratis: "none" };

describe("deriveLineTax — la fila no guarda el impuesto sugerido", () => {
  it("sin mapa válido no se puede derivar: la pantalla lo dice y no se guarda", () => {
    expect(deriveLineTax(SUGGESTED_TAX, undefined, "arroz")).toBeNull();
  });

  it("sin insumo todavía, tampoco", () => {
    expect(deriveLineTax(SUGGESTED_TAX, MAPA, null)).toBeNull();
  });

  it("con mapa, sale el impuesto del insumo", () => {
    expect(deriveLineTax(SUGGESTED_TAX, MAPA, "arroz")).toEqual({
      choice: { ivaPct: 5, inc: false }, incRaw: "", incIsPct: true, origin: "suggested",
    });
  });

  it("un insumo que no está en el mapa nace SIN impuesto, como lo resolverá el servidor", () => {
    expect(deriveLineTax(SUGGESTED_TAX, MAPA, "desconocido")).toMatchObject({
      choice: { ivaPct: 0, inc: false }, origin: "suggested",
    });
  });

  it("un mapa VÁLIDO pero vacío sí deriva: ese comercio no tiene impuestos por defecto", () => {
    expect(deriveLineTax(SUGGESTED_TAX, {}, "arroz")).toMatchObject({ choice: { ivaPct: 0, inc: false } });
  });

  it("el consumo de una sugerencia nunca trae importe", () => {
    expect(deriveLineTax(SUGGESTED_TAX, MAPA, "aceite")).toEqual({
      choice: { ivaPct: 19, inc: true }, incRaw: "", incIsPct: true, origin: "suggested",
    });
  });
});

describe("lo editado viaja con la fila", () => {
  const editada = editLineTax({ ivaPct: 8, inc: true }, "50", false);

  it("se deriva de sí misma, sin mapa y sin insumo", () => {
    expect(deriveLineTax(editada, undefined, null)).toEqual({
      choice: { ivaPct: 8, inc: true }, incRaw: "50", incIsPct: false, origin: "edited",
    });
  });

  it("el mapa NO la pisa", () => {
    expect(deriveLineTax(editada, MAPA, "arroz")).toMatchObject({ choice: { ivaPct: 8, inc: true } });
  });

  it("un 0 elegido a propósito se conserva", () => {
    const cero = editLineTax({ ivaPct: 0, inc: false });
    expect(deriveLineTax(cero, MAPA, "arroz")).toMatchObject({ choice: { ivaPct: 0, inc: false } });
  });

  it("quitar el consumo borra su importe", () => {
    expect(editLineTax({ ivaPct: 19, inc: false }, "50", false)).toMatchObject({ incRaw: "" });
  });
});

describe("propiedad: derivar es una función pura del mapa y el insumo", () => {
  const insumos = ["arroz", "aceite", "gratis", "desconocido"];
  const mapas: (Record<string, string> | undefined)[] = [undefined, {}, MAPA, { arroz: "ilegible" }];

  it("mismo mapa y mismo insumo ⇒ mismo resultado, siempre", () => {
    for (const mapa of mapas) {
      for (const insumo of insumos) {
        const a = deriveLineTax(SUGGESTED_TAX, mapa, insumo);
        const b = deriveLineTax(SUGGESTED_TAX, mapa, insumo);
        expect(a).toEqual(b);
      }
    }
  });

  it("el ORDEN en que se llegue no cambia nada: no hay estado que arrastrar", () => {
    // A → B → A da lo mismo que ir directo a A. Es lo que hacía fallar el
    // modelo anterior, que copiaba el impuesto dentro de la fila.
    const directo = deriveLineTax(SUGGESTED_TAX, MAPA, "arroz");
    const idaYVuelta = [undefined, { arroz: "iva:19" }, MAPA]
      .map((m) => deriveLineTax(SUGGESTED_TAX, m, "arroz"))
      .at(-1);
    expect(idaYVuelta).toEqual(directo);
  });

  it("una fila sugerida nunca deriva un valor sin mapa", () => {
    for (const insumo of insumos) {
      expect(deriveLineTax(SUGGESTED_TAX, undefined, insumo)).toBeNull();
    }
  });

  it("una fila editada deriva lo suyo con CUALQUIER mapa", () => {
    const editada: LineTax = editLineTax({ ivaPct: 5, inc: false });
    for (const mapa of mapas) {
      expect(deriveLineTax(editada, mapa, "arroz")).toMatchObject({ choice: { ivaPct: 5, inc: false } });
    }
  });
});

describe("volver al sugerido sin dañar la línea", () => {
  it("cambiar solo el origen deja la fila derivando del mapa otra vez", () => {
    const editada = editLineTax({ ivaPct: 8, inc: true }, "50", false);
    expect(deriveLineTax(editada, MAPA, "arroz")).toMatchObject({ choice: { ivaPct: 8, inc: true }, origin: "edited" });
    // «Usar el sugerido» es exactamente esto: volver a `SUGGESTED_TAX`.
    expect(deriveLineTax(SUGGESTED_TAX, MAPA, "arroz")).toMatchObject({
      choice: { ivaPct: 5, inc: false }, incRaw: "", origin: "suggested",
    });
  });

  it("reelegir la MISMA tarifa que la sugerida deja la fila editada, no sugerida", () => {
    // Por eso hace falta la opción aparte: elegir «IVA 5 %» cuando el
    // sugerido ya era 5 % no devuelve la fila a su origen.
    const comoSugerida = editLineTax({ ivaPct: 5, inc: false });
    expect(deriveLineTax(comoSugerida, MAPA, "arroz")!.origin).toBe("edited");
    expect(deriveLineTax(SUGGESTED_TAX, MAPA, "arroz")!.origin).toBe("suggested");
  });
});
