// Proveedor escrito pero no elegido en el gasto: cuándo hay texto
// pendiente, cuándo se marca en rojo y cuándo se bloquea el guardado.
import { describe, expect, it } from "vitest";
import {
  showUnmatchedSupplierError,
  unmatchedSupplierBlocksSave,
  unmatchedSupplierText,
} from "./unmatchedSupplier";

describe("unmatchedSupplierText", () => {
  it("texto escrito sin proveedor elegido → pendiente (recortado)", () => {
    expect(unmatchedSupplierText(null, "  Ferretería López ")).toBe("Ferretería López");
  });
  it("elegir de la lista (o crear: el anfitrión fija el id) → sin pendiente", () => {
    expect(unmatchedSupplierText("s1", null)).toBeNull();
    expect(unmatchedSupplierText("s1", "Ferre")).toBeNull();
  });
  it("borrar el texto → sin pendiente", () => {
    expect(unmatchedSupplierText(null, "")).toBeNull();
    expect(unmatchedSupplierText(null, "   ")).toBeNull();
    expect(unmatchedSupplierText(null, null)).toBeNull();
  });
});

describe("showUnmatchedSupplierError", () => {
  it("se pinta solo después de salir del campo o de intentar guardar", () => {
    expect(showUnmatchedSupplierError({ unmatched: "Ferre", checked: false, creating: false })).toBe(false);
    expect(showUnmatchedSupplierError({ unmatched: "Ferre", checked: true, creating: false })).toBe(true);
  });
  it("no estorba mientras está abierta el alta rápida", () => {
    expect(showUnmatchedSupplierError({ unmatched: "Ferre", checked: true, creating: true })).toBe(false);
  });
  it("sin texto pendiente no hay error", () => {
    expect(showUnmatchedSupplierError({ unmatched: null, checked: true, creating: false })).toBe(false);
  });
});

describe("unmatchedSupplierBlocksSave", () => {
  it("con texto pendiente NO se guarda; sin él, sí", () => {
    expect(unmatchedSupplierBlocksSave("Ferre")).toBe(true);
    expect(unmatchedSupplierBlocksSave(null)).toBe(false);
  });
});
