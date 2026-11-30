import { describe, expect, it } from "vitest";
import { shiftPaymentPlace } from "./shiftPaymentPlace";

const base = {
  shortCode: "A4F2-77C496-58E6EF-6C25C8",
  orderType: "dineIn",
  pickupName: null as string | null,
  customerName: null as string | null,
  table: { number: 7, label: null as string | null, kind: "standard" },
};

/**
 * El renglón tal cual lo armaba `origin/main` (shiftReport.ts):
 *
 *     table.kind === "manual"
 *       ? table.label
 *       : `Mesa ${table.number}${table.label ? ` · ${table.label}` : ""}`
 *
 * El informe del turno cerrado se compara contra turnos anteriores: la
 * fila FÍSICA tiene que decir exactamente esto.
 */
function legacyLabel(table: { number: number; label: string | null; kind: string }): string | null {
  if (table.kind === "manual") return table.label;
  return `Mesa ${table.number}${table.label ? ` · ${table.label}` : ""}`;
}

describe("shiftPaymentPlace — la fila física no cambia", () => {
  it.each([
    ["mesa sin etiqueta", { number: 7, label: null, kind: "standard" }],
    ["mesa con etiqueta", { number: 7, label: "Terraza", kind: "standard" }],
    ["mostrador (mesa 0)", { number: 0, label: null, kind: "standard" }],
    ["mostrador con etiqueta", { number: 0, label: "Mostrador", kind: "standard" }],
  ])("%s: idéntico a origin/main", (_name, table) => {
    expect(shiftPaymentPlace({ ...base, table })).toBe(legacyLabel(table));
  });

  it("la mesa con etiqueta conserva el NÚMERO, que era la regresión", () => {
    expect(
      shiftPaymentPlace({ ...base, table: { number: 7, label: "Terraza", kind: "standard" } }),
    ).toBe("Mesa 7 · Terraza");
  });

  it("sin mesa sigue siendo null", () => {
    expect(shiftPaymentPlace({ ...base, table: null })).toBeNull();
  });
});

describe("shiftPaymentPlace — sólo cambian las filas ocultas", () => {
  it("una recogida ya no dice «Mesa -1»", () => {
    expect(
      shiftPaymentPlace({
        ...base,
        orderType: "pickup",
        pickupName: "Ana",
        table: { number: -1, label: null, kind: "pickup" },
      }),
    ).toBe("Recogida · Ana");
  });

  it("una venta de caja se nombra por su cliente", () => {
    expect(
      shiftPaymentPlace({
        ...base,
        customerName: "Laura",
        table: { number: -1000, label: null, kind: "pos" },
      }),
    ).toBe("Caja · Laura");
  });

  it("una factura manual suma su código al rótulo", () => {
    expect(
      shiftPaymentPlace({
        ...base,
        table: { number: -100, label: "Factura manual", kind: "manual" },
      }),
    ).toBe("Factura manual · A4F2");
  });

  it("ninguna fila oculta escribe su número", () => {
    for (const table of [
      { number: -1, label: null, kind: "pickup" },
      { number: -100, label: "Factura manual", kind: "manual" },
      { number: -1000, label: null, kind: "pos" },
    ]) {
      expect(shiftPaymentPlace({ ...base, table })).not.toContain("-");
    }
  });
});
