import { describe, expect, it } from "vitest";
import { CUSTOMER_NAME_MAX_LENGTH, normalizeCustomerName } from "./customerName";

describe("normalizeCustomerName", () => {
  it("deja en paz un nombre normal", () => {
    expect(normalizeCustomerName("Laura")).toBe("Laura");
    expect(normalizeCustomerName("María Fernanda")).toBe("María Fernanda");
  });

  it("recorta los extremos", () => {
    expect(normalizeCustomerName("  Laura  ")).toBe("Laura");
  });

  it("colapsa saltos de línea y tabulaciones: una comanda es de una línea", () => {
    expect(normalizeCustomerName("Laura\nGómez")).toBe("Laura Gómez");
    expect(normalizeCustomerName("Laura\r\n\tGómez")).toBe("Laura Gómez");
    expect(normalizeCustomerName("Laura    Gómez")).toBe("Laura Gómez");
    expect(normalizeCustomerName("\n\nLaura\n\n")).toBe("Laura");
  });

  it.each([null, undefined, "", "   ", "\n", "\t\r\n "])(
    "sin nada útil (%j) devuelve null, nunca cadena vacía",
    (raw) => {
      expect(normalizeCustomerName(raw)).toBeNull();
    },
  );

  it("corta en el tope para que no empuje el precio fuera del papel", () => {
    const largo = "a".repeat(200);
    expect(normalizeCustomerName(largo)).toHaveLength(CUSTOMER_NAME_MAX_LENGTH);
  });

  it("el tope se mide DESPUÉS de colapsar los espacios", () => {
    // 40 letras separadas por espacios dobles: colapsa a 79 y corta en 40.
    const raw = Array.from({ length: 40 }, (_, i) => String(i % 10)).join("  ");
    expect(normalizeCustomerName(raw)).toHaveLength(CUSTOMER_NAME_MAX_LENGTH);
  });

  it("un nombre que cabe justo no se toca", () => {
    const justo = "b".repeat(CUSTOMER_NAME_MAX_LENGTH);
    expect(normalizeCustomerName(justo)).toBe(justo);
  });

  it("no es string ⇒ null (datos viejos o un cuerpo manipulado)", () => {
    expect(normalizeCustomerName(42 as unknown as string)).toBeNull();
  });
});
