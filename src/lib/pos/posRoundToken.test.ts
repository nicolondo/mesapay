// La identidad de un intento: se guarda, no se reconstruye.
import { describe, expect, it } from "vitest";
import { canonicalRoundBody, roundBodyHash } from "./posRoundToken";

const unaLinea = [{ menuItemId: "m1", qty: 1, selections: { tam: "Grande" }, notes: "sin azúcar" }];

describe("la huella del intento", () => {
  it("el mismo cuerpo da la misma huella", () => {
    expect(roundBodyHash(unaLinea)).toBe(roundBodyHash([{ ...unaLinea[0] }]));
  });

  it("el orden en que llegaron las CLAVES no cambia nada", () => {
    const a = [{ menuItemId: "m1", qty: 1, selections: { a: "1", b: "2" } }];
    const b = [{ menuItemId: "m1", qty: 1, selections: { b: "2", a: "1" } }];
    expect(roundBodyHash(a)).toBe(roundBodyHash(b));
  });

  /** El falso 200 que encontró la revisión. */
  it("«A» y «B» NO dan la misma huella que una opción llamada «A|B»", () => {
    const dos = [{ menuItemId: "m1", qty: 1, selections: { g: ["A", "B"] } }];
    const una = [{ menuItemId: "m1", qty: 1, selections: { g: ["A|B"] } }];
    expect(roundBodyHash(dos)).not.toBe(roundBodyHash(una));
  });

  it("el orden DENTRO de una lista de opciones sí cuenta: llega tal cual", () => {
    const ab = [{ menuItemId: "m1", qty: 1, selections: { g: ["A", "B"] } }];
    const ba = [{ menuItemId: "m1", qty: 1, selections: { g: ["B", "A"] } }];
    // La copia inmutable reenvía exactamente lo que viajó, así que esto
    // nunca se da en un reintento; se fija para que quede explícito.
    expect(roundBodyHash(ab)).not.toBe(roundBodyHash(ba));
  });

  it("una unidad más cambia la huella", () => {
    expect(roundBodyHash(unaLinea)).not.toBe(roundBodyHash([{ ...unaLinea[0], qty: 2 }]));
  });

  it("otra nota cambia la huella", () => {
    expect(roundBodyHash(unaLinea)).not.toBe(roundBodyHash([{ ...unaLinea[0], notes: "con azúcar" }]));
  });

  it("una nota ausente y una nula son lo mismo", () => {
    const sin = [{ menuItemId: "m1", qty: 1 }];
    const nula = [{ menuItemId: "m1", qty: 1, notes: null }];
    expect(roundBodyHash(sin)).toBe(roundBodyHash(nula));
  });

  it("el cuerpo canónico es texto estable y ordenado", () => {
    expect(canonicalRoundBody([{ menuItemId: "m1", qty: 2 }]))
      .toBe('[{"menuItemId":"m1","notes":null,"qty":2,"selections":null}]');
  });

  it("es un sha-256 en hexadecimal", () => {
    expect(roundBodyHash(unaLinea)).toMatch(/^[0-9a-f]{64}$/);
  });
});
