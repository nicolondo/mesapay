import { describe, expect, it } from "vitest";
import { waiterCallLabel, waiterCallTablesWhere } from "./waiterCallPlace";

const tTable = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}:${Object.values(values).join(",")}` : key;
const tPlace = (key: string) => `place.${key}`;

/**
 * El rótulo tal cual lo armaba `origin/main` (serve/page.tsx):
 *
 *     t.label ?? tr("tableLabel", { number: t.number })
 */
function legacyLabel(table: { number: number; label: string | null }): string {
  return table.label ?? tTable("tableLabel", { number: table.number });
}

/** ¿Entraba esta fila al Salón en `origin/main`? Sí: no filtraba por kind. */
function legacyIncluded(): boolean {
  return true;
}

function included(kind: string): boolean {
  return waiterCallTablesWhere.kind.not !== kind;
}

describe("qué filas entran al Salón", () => {
  it.each([
    ["mesa normal", "standard"],
    ["recogida", "pickup"],
    ["factura manual", "manual"],
  ])("%s sigue entrando, como en origin/main", (_name, kind) => {
    expect(included(kind)).toBe(legacyIncluded());
  });

  it("sólo el tiquete de caja queda fuera", () => {
    expect(included("pos")).toBe(false);
  });
});

describe("cómo se rotulan — las mesas físicas no cambian", () => {
  it.each([
    ["mesa sin etiqueta", { number: 7, label: null, kind: "standard" }],
    ["mesa con etiqueta", { number: 7, label: "Terraza", kind: "standard" }],
    ["mostrador (mesa 0)", { number: 0, label: null, kind: "standard" }],
    ["mostrador con etiqueta", { number: 0, label: "Mostrador", kind: "standard" }],
  ])("%s: idéntico a origin/main", (_name, table) => {
    expect(waiterCallLabel(table, tTable, tPlace)).toBe(legacyLabel(table));
  });
});

describe("cómo se rotulan — las filas ocultas dejan de decir «Mesa -n»", () => {
  it("una recogida SIN orden dice «Recogida», no «Mesa -1»", () => {
    const table = { number: -1, label: null, kind: "pickup" };
    expect(legacyLabel(table)).toBe("tableLabel:-1"); // lo que decía antes
    expect(waiterCallLabel(table, tTable, tPlace)).toBe("place.pickupPlace");
  });

  it("una recogida con etiqueta tampoco usa la etiqueta interna", () => {
    expect(
      waiterCallLabel({ number: -1, label: "Pickup", kind: "pickup" }, tTable, tPlace),
    ).toBe("place.pickupPlace");
  });

  it("una factura manual dice «Factura manual», no «Mesa -100»", () => {
    expect(
      waiterCallLabel({ number: -100, label: "Factura manual", kind: "manual" }, tTable, tPlace),
    ).toBe("place.manualPlace");
  });

  it("ningún rótulo escribe un número negativo", () => {
    for (const table of [
      { number: -1, label: null, kind: "pickup" },
      { number: -100, label: null, kind: "manual" },
    ]) {
      expect(waiterCallLabel(table, tTable, tPlace)).not.toContain("-");
    }
  });
});

describe("las claves existen en los tres idiomas", () => {
  it("pickupPlace y manualPlace", async () => {
    const catalogs = await Promise.all([
      import("../../../messages/es.json"),
      import("../../../messages/en.json"),
      import("../../../messages/pt.json"),
    ]);
    for (const c of catalogs) {
      const ns = (c.default as unknown as Record<string, Record<string, string>>).orderPlace;
      expect(typeof ns.pickupPlace).toBe("string");
      expect(typeof ns.manualPlace).toBe("string");
    }
  });
});
