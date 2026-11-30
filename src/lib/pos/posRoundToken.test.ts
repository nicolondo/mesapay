// El mismo token con otro cuerpo NO es un reintento.
import { describe, expect, it } from "vitest";
import { roundBodySignature, sameRoundBody } from "./posRoundToken";

const guardado = [
  { menuItemId: "m1", qty: 1, modifierSelections: { tam: "Grande" }, notes: "sin azúcar" },
];
const cuerpo = [
  { menuItemId: "m1", qty: 1, selections: { tam: "Grande" }, notes: "sin azúcar" },
];

describe("comparar el reintento con lo guardado", () => {
  it("el mismo cuerpo coincide", () => {
    expect(sameRoundBody(guardado, cuerpo)).toBe(true);
  });

  it("una unidad más NO coincide: eso es un envío nuevo", () => {
    expect(sameRoundBody(guardado, [{ ...cuerpo[0], qty: 2 }])).toBe(false);
  });

  it("un plato más tampoco", () => {
    expect(sameRoundBody(guardado, [...cuerpo, { menuItemId: "m2", qty: 1 }])).toBe(false);
  });

  it("otra opción tampoco", () => {
    expect(sameRoundBody(guardado, [{ ...cuerpo[0], selections: { tam: "Mediano" } }])).toBe(false);
  });

  it("otra nota tampoco", () => {
    expect(sameRoundBody(guardado, [{ ...cuerpo[0], notes: "con azúcar" }])).toBe(false);
  });

  it("el ORDEN de los platos no cambia nada", () => {
    const a = [
      { menuItemId: "m1", qty: 1, modifierSelections: null, notes: null },
      { menuItemId: "m2", qty: 2, modifierSelections: null, notes: null },
    ];
    const b = [
      { menuItemId: "m2", qty: 2 },
      { menuItemId: "m1", qty: 1 },
    ];
    expect(sameRoundBody(a, b)).toBe(true);
  });

  it("el orden en que se tocaron las opciones tampoco", () => {
    const a = [{ menuItemId: "m1", qty: 1, modifierSelections: { extras: ["leche", "canela"] }, notes: null }];
    const b = [{ menuItemId: "m1", qty: 1, selections: { extras: ["canela", "leche"] } }];
    expect(sameRoundBody(a, b)).toBe(true);
  });

  it("una nota vacía y una nota ausente son lo mismo", () => {
    const a = [{ menuItemId: "m1", qty: 1, modifierSelections: null, notes: "  " }];
    expect(sameRoundBody(a, [{ menuItemId: "m1", qty: 1 }])).toBe(true);
  });

  it("la firma es estable y ordenada", () => {
    expect(roundBodySignature([{ menuItemId: "b", qty: 1 }, { menuItemId: "a", qty: 1 }]))
      .toEqual(roundBodySignature([{ menuItemId: "a", qty: 1 }, { menuItemId: "b", qty: 1 }]));
  });
});
