import { describe, expect, it } from "vitest";
import { applyRangeSelection, selectedOutsideCount } from "./rangeSelection";

const order = ["a", "b", "c", "d", "e"];
const sel = (...ids: string[]) => new Set(ids);
const ids = (r: { selected: ReadonlySet<string> }) => [...r.selected].sort();

describe("applyRangeSelection", () => {
  it("sin Shift marca y desmarca una sola fila, y queda de ancla", () => {
    const first = applyRangeSelection(sel(), order, "b", null, false);
    expect(ids(first)).toEqual(["b"]);
    expect(first.anchor).toBe("b");
    expect(ids(applyRangeSelection(first.selected, order, "b", "b", false))).toEqual([]);
  });

  it("Shift marca TODO el tramo entre el ancla y la fila pulsada", () => {
    const r = applyRangeSelection(sel("b"), order, "d", "b", true);
    expect(ids(r)).toEqual(["b", "c", "d"]);
    expect(r.anchor).toBe("d");
  });

  it("el tramo funciona igual hacia arriba", () => {
    expect(ids(applyRangeSelection(sel("d"), order, "b", "d", true))).toEqual(["b", "c", "d"]);
  });

  it("Shift sobre una fila YA marcada DESMARCA el tramo", () => {
    expect(ids(applyRangeSelection(sel("a", "b", "c", "d"), order, "c", "a", true))).toEqual(["d"]);
  });

  it("lo que manda es el estado de la casilla pulsada, no el del ancla", () => {
    // El ancla "a" está marcada y "c" no: pulsar "c" con Shift MARCA el tramo.
    expect(ids(applyRangeSelection(sel("a"), order, "c", "a", true))).toEqual(["a", "b", "c"]);
  });

  it("conserva lo seleccionado fuera del tramo", () => {
    expect(ids(applyRangeSelection(sel("e"), order, "c", "a", true))).toEqual(["a", "b", "c", "e"]);
  });

  it("sin ancla, Shift se comporta como un clic normal", () => {
    expect(ids(applyRangeSelection(sel(), order, "c", null, true))).toEqual(["c"]);
  });

  it("un ancla que ya no está a la vista (cambió el filtro) no arrastra el tramo", () => {
    expect(ids(applyRangeSelection(sel(), order, "c", "zz", true))).toEqual(["c"]);
  });

  it("el tramo es el del ORDEN VISIBLE, no el de la lista original", () => {
    const reordered = ["e", "d", "c", "b", "a"];
    expect(ids(applyRangeSelection(sel(), reordered, "c", "e", true))).toEqual(["c", "d", "e"]);
  });

  it("el tramo de una fila consigo misma es esa fila", () => {
    expect(ids(applyRangeSelection(sel(), order, "c", "c", true))).toEqual(["c"]);
  });

  it("nunca pierde ids seleccionados que hoy no se ven", () => {
    const r = applyRangeSelection(sel("fuera-1", "fuera-2"), order, "b", "a", true);
    expect(ids(r)).toEqual(["a", "b", "fuera-1", "fuera-2"]);
  });
});

describe("selectedOutsideCount", () => {
  it("cuenta los seleccionados que el filtro actual deja fuera", () => {
    expect(selectedOutsideCount(sel("a", "z"), order)).toBe(1);
    expect(selectedOutsideCount(sel("a", "b"), order)).toBe(0);
    expect(selectedOutsideCount(sel(), order)).toBe(0);
  });
});
