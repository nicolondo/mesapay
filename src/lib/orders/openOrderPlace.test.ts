import { describe, expect, it } from "vitest";
import {
  openOrderLegacyLabel,
  openOrderPlace,
  openOrderPlaceLabel,
  type OpenOrderPlace,
} from "./openOrderPlace";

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

describe("openOrderPlaceLabel — el servidor y el sondeo dicen lo mismo", () => {
  it("reusa las claves compartidas del namespace `orderPlace`", () => {
    expect(openOrderPlaceLabel({ kind: "table", number: 7, label: null })).toEqual({
      key: "table",
      values: { number: 7 },
    });
    expect(openOrderPlaceLabel({ kind: "table", number: 7, label: "Terraza" })).toEqual({
      key: "tableWithLabel",
      values: { number: 7, label: "Terraza" },
    });
    expect(openOrderPlaceLabel({ kind: "pickup", name: "Ana" })).toEqual({
      key: "pickup",
      values: { name: "Ana" },
    });
    expect(openOrderPlaceLabel({ kind: "counter", name: "Laura" })).toEqual({
      key: "counter",
      values: { name: "Laura" },
    });
    expect(openOrderPlaceLabel({ kind: "manual", name: "A4F2" })).toEqual({
      key: "manual",
      values: { name: "A4F2" },
    });
  });

  it("«para llevar» es el único caso propio de esta lista", () => {
    expect(openOrderPlaceLabel({ kind: "takeaway" })).toEqual({ key: "takeaway" });
  });

  it("todas las claves existen en los tres idiomas", async () => {
    const catalogs = await Promise.all([
      import("../../../messages/es.json"),
      import("../../../messages/en.json"),
      import("../../../messages/pt.json"),
    ]);
    const places: OpenOrderPlace[] = [
      { kind: "table", number: 7, label: null },
      { kind: "table", number: 7, label: "Terraza" },
      { kind: "pickup", name: "Ana" },
      { kind: "counter", name: "Laura" },
      { kind: "manual", name: "A4F2" },
      { kind: "takeaway" },
    ];
    for (const c of catalogs) {
      const ns = (c.default as unknown as Record<string, Record<string, string>>).orderPlace;
      for (const place of places) {
        expect(typeof ns[openOrderPlaceLabel(place).key]).toBe("string");
      }
    }
  });
});
