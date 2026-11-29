import { describe, expect, it } from "vitest";
import { closeOfDayPlaceCell } from "./closeOfDayPlace";

const base = {
  shortCode: "A4F2-77C496-58E6EF-6C25C8",
  orderType: "dineIn",
  pickupName: null,
  customerName: null,
  table: { number: 7, kind: "standard" },
};

describe("closeOfDayPlaceCell", () => {
  it("una mesa del salón escribe su número, como siempre", () => {
    expect(closeOfDayPlaceCell(base)).toBe("7");
  });

  it("el mostrador (mesa 0) se escribe con su nombre", () => {
    expect(closeOfDayPlaceCell({ ...base, table: { number: 0, kind: "standard" } })).toBe(
      "Mostrador",
    );
  });

  it("ninguna fila oculta escribe ya su número negativo", () => {
    for (const table of [
      { number: -1, kind: "pickup" },
      { number: -100, kind: "manual" },
      { number: -1000, kind: "pos" },
    ]) {
      expect(closeOfDayPlaceCell({ ...base, table })).not.toContain("-");
    }
  });

  it("recogida, factura manual y caja se nombran por quien las pidió", () => {
    expect(
      closeOfDayPlaceCell({
        ...base,
        orderType: "pickup",
        pickupName: "Ana",
        table: { number: -1, kind: "pickup" },
      }),
    ).toBe("Recogida · Ana");
    expect(closeOfDayPlaceCell({ ...base, table: { number: -100, kind: "manual" } })).toBe(
      "Factura manual · A4F2",
    );
    expect(
      closeOfDayPlaceCell({
        ...base,
        customerName: "Laura",
        table: { number: -1000, kind: "pos" },
      }),
    ).toBe("Caja · Laura");
  });

  it("una venta de caja sin nombre se identifica con el código corto", () => {
    expect(closeOfDayPlaceCell({ ...base, table: { number: -1000, kind: "pos" } })).toBe(
      "Caja · A4F2",
    );
  });
});
