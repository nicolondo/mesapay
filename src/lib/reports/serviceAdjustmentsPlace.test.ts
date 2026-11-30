import { describe, expect, it } from "vitest";
import { serviceAdjustmentPlace } from "./serviceAdjustmentsPlace";

const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}:${Object.values(values).join(",")}` : key;
const tPlace = (key: string, values?: Record<string, string | number>) =>
  values ? `place.${key}:${Object.values(values).join(",")}` : `place.${key}`;

const base = {
  tableNumber: 7,
  tableKind: "standard" as string | null,
  orderType: "dineIn" as string | null,
  pickupName: null as string | null,
  customerName: null as string | null,
  shortCode: "A4F2-77C496" as string | null,
};

describe("serviceAdjustmentPlace — las filas físicas no cambian", () => {
  it.each([0, 1, 7, 99])("la mesa %s dice lo de siempre", (tableNumber) => {
    expect(serviceAdjustmentPlace({ ...base, tableNumber }, t, tPlace)).toBe(
      `tableNumber:${tableNumber}`,
    );
  });
  it("sin mesa, lo de siempre", () => {
    expect(serviceAdjustmentPlace({ ...base, tableNumber: null }, t, tPlace)).toBe("noTable");
  });
});

describe("serviceAdjustmentPlace — sólo cambian las filas negativas", () => {
  it("una factura manual ya no dice «Mesa -100»", () => {
    expect(
      serviceAdjustmentPlace({ ...base, tableNumber: -100, tableKind: "manual" }, t, tPlace),
    ).toBe("place.manual:A4F2");
  });
  it("una venta de caja se nombra por su cliente", () => {
    expect(
      serviceAdjustmentPlace(
        { ...base, tableNumber: -1000, tableKind: "pos", customerName: "Laura" },
        t,
        tPlace,
      ),
    ).toBe("place.counter:Laura");
  });
  it("una recogida, por quien recoge", () => {
    expect(
      serviceAdjustmentPlace(
        { ...base, tableNumber: -1, tableKind: "pickup", orderType: "pickup", pickupName: "Ana" },
        t,
        tPlace,
      ),
    ).toBe("place.pickup:Ana");
  });
  it("sin código ni nombre, nunca queda vacío", () => {
    const out = serviceAdjustmentPlace(
      { ...base, tableNumber: -1000, tableKind: "pos", shortCode: null },
      t,
      tPlace,
    );
    expect(out.startsWith("place.counter:")).toBe(true);
    expect(out.length).toBeGreaterThan("place.counter:".length);
  });
});
