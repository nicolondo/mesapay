import { describe, expect, it } from "vitest";
import { customerNameSchema } from "./customerNameSchema";
import { CUSTOMER_NAME_MAX_LENGTH } from "./customerName";

describe("customerNameSchema — lo que acepta el servidor al escribir", () => {
  it("normaliza igual que la lectura: un solo contrato", () => {
    expect(customerNameSchema.parse("  Laura\nGómez ")).toBe("Laura Gómez");
  });
  it("recorta al tope", () => {
    expect(customerNameSchema.parse("z".repeat(100))).toHaveLength(CUSTOMER_NAME_MAX_LENGTH);
  });
  it.each([null, undefined, "", "   "])("sin nombre (%j) guarda null", (raw) => {
    expect(customerNameSchema.parse(raw)).toBeNull();
  });
  it("rechaza un cuerpo descaradamente largo: eso no es un nombre", () => {
    expect(() => customerNameSchema.parse("z".repeat(5000))).toThrow();
  });
});
