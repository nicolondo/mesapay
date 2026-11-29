import { describe, expect, it } from "vitest";
import { openOrderLegacyLabel, openOrderPlace } from "./openOrderPlace";

const base = {
  shortCode: "A4F2-77C496-58E6EF-6C25C8",
  orderType: "dineIn",
  pickupName: null,
  customerName: null,
  table: { number: 7, label: null, kind: "standard" },
};

describe("openOrderPlace", () => {
  it("una mesa del salón conserva su número y su etiqueta", () => {
    expect(openOrderPlace(base)).toEqual({ kind: "table", number: 7, label: null });
    expect(
      openOrderPlace({ ...base, table: { number: 7, label: "Terraza", kind: "standard" } }),
    ).toEqual({ kind: "table", number: 7, label: "Terraza" });
  });
  it("una cuenta sin mesa es para llevar", () => {
    expect(openOrderPlace({ ...base, table: null })).toEqual({ kind: "takeaway" });
  });
  it("un tiquete de caja sin cobrar se nombra por su cliente", () => {
    expect(
      openOrderPlace({
        ...base,
        customerName: "Laura",
        table: { number: -1000, label: null, kind: "pos" },
      }),
    ).toEqual({ kind: "counter", name: "Laura" });
  });
  it("una factura manual se nombra por su código, no por «Mesa -100»", () => {
    expect(
      openOrderPlace({
        ...base,
        table: { number: -100, label: "Factura manual", kind: "manual" },
      }),
    ).toEqual({ kind: "manual", name: "A4F2" });
  });
});

describe("openOrderLegacyLabel — lo que ve el color anterior del deploy", () => {
  it("la mesa del salón dice exactamente lo de siempre", () => {
    expect(openOrderLegacyLabel(base)).toBe("Mesa 7");
    expect(
      openOrderLegacyLabel({ ...base, table: { number: 7, label: "Terraza", kind: "standard" } }),
    ).toBe("Terraza");
    expect(openOrderLegacyLabel({ ...base, table: null })).toBe("Para llevar");
  });
  it("una fila oculta ya no imprime su número negativo", () => {
    expect(
      openOrderLegacyLabel({
        ...base,
        customerName: "Laura",
        table: { number: -1000, label: null, kind: "pos" },
      }),
    ).toBe("Caja · Laura");
    expect(
      openOrderLegacyLabel({
        ...base,
        table: { number: -100, label: "Factura manual", kind: "manual" },
      }),
    ).toBe("Factura manual · A4F2");
    expect(
      openOrderLegacyLabel({
        ...base,
        orderType: "pickup",
        pickupName: "Ana",
        table: { number: -1, label: null, kind: "pickup" },
      }),
    ).toBe("Recogida · Ana");
  });
});
