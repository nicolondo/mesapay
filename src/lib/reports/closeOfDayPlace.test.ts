import { describe, expect, it } from "vitest";
import { closeOfDayPlaceCell } from "./closeOfDayPlace";

const base = {
  shortCode: "A4F2-77C496-58E6EF-6C25C8",
  orderType: "dineIn",
  pickupName: null,
  customerName: null,
  table: { number: 7, kind: "standard" },
};

/**
 * La celda tal cual la escribía `origin/main` (route.ts:98):
 *
 *     counterMode ? csvField("Mostrador") : p.order.table.number
 *
 * Es el contrato con los contadores que leen este CSV. Las filas FÍSICAS
 * (número ≥ 0) tienen que seguir dando exactamente esto, en las cuatro
 * combinaciones de modo de servicio × número — incluido el caso raro pero
 * real de un comercio en `counter` con mesas numeradas, porque el admin
 * puede cambiar el modo sin borrarlas.
 */
function legacyCell(tableNumber: number, counterMode: boolean): string {
  return counterMode ? "Mostrador" : String(tableNumber);
}

describe("closeOfDayPlaceCell — las filas físicas no cambian", () => {
  const physicalNumbers = [0, 1, 7, 12, 99];
  it.each([true, false])("serviceMode counter=%s: idéntico a origin/main", (counterMode) => {
    for (const number of physicalNumbers) {
      expect(closeOfDayPlaceCell({ ...base, table: { number, kind: "standard" } }, counterMode)).toBe(
        legacyCell(number, counterMode),
      );
    }
  });

  it("en `counter`, una mesa numerada sigue diciendo «Mostrador» (no «7»)", () => {
    expect(closeOfDayPlaceCell({ ...base, table: { number: 7, kind: "standard" } }, true)).toBe(
      "Mostrador",
    );
  });

  it("en `table`, el mostrador (mesa 0) sigue diciendo «0» (no «Mostrador»)", () => {
    expect(closeOfDayPlaceCell({ ...base, table: { number: 0, kind: "standard" } }, false)).toBe(
      "0",
    );
  });

  it("un nombre de cliente no se cuela en una fila física", () => {
    expect(
      closeOfDayPlaceCell(
        { ...base, customerName: "Laura", table: { number: 7, kind: "standard" } },
        false,
      ),
    ).toBe("7");
  });
});

describe("closeOfDayPlaceCell — sólo cambian las filas de número negativo", () => {
  it("ninguna escribe ya su número negativo, en los dos modos", () => {
    for (const counterMode of [true, false]) {
      for (const table of [
        { number: -1, kind: "pickup" },
        { number: -100, kind: "manual" },
        { number: -1000, kind: "pos" },
      ]) {
        expect(closeOfDayPlaceCell({ ...base, table }, counterMode)).not.toContain("-");
      }
    }
  });

  it("recogida, factura manual y caja se nombran por quien pidió", () => {
    expect(
      closeOfDayPlaceCell(
        { ...base, orderType: "pickup", pickupName: "Ana", table: { number: -1, kind: "pickup" } },
        false,
      ),
    ).toBe("Recogida · Ana");
    expect(closeOfDayPlaceCell({ ...base, table: { number: -100, kind: "manual" } }, false)).toBe(
      "Factura manual · A4F2",
    );
    expect(
      closeOfDayPlaceCell(
        { ...base, customerName: "Laura", table: { number: -1000, kind: "pos" } },
        false,
      ),
    ).toBe("Caja · Laura");
  });

  it("en `counter` también se nombran: antes todas decían «Mostrador»", () => {
    expect(
      closeOfDayPlaceCell(
        { ...base, customerName: "Laura", table: { number: -1000, kind: "pos" } },
        true,
      ),
    ).toBe("Caja · Laura");
    expect(
      closeOfDayPlaceCell(
        { ...base, orderType: "pickup", pickupName: "Ana", table: { number: -1, kind: "pickup" } },
        true,
      ),
    ).toBe("Recogida · Ana");
  });

  it("una venta de caja sin nombre se identifica con el código corto", () => {
    expect(closeOfDayPlaceCell({ ...base, table: { number: -1000, kind: "pos" } }, false)).toBe(
      "Caja · A4F2",
    );
  });
});
