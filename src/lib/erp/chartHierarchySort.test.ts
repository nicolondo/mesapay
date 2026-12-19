import { describe, expect, it } from "vitest";
import { sortChartHierarchy, type ChartAccountRow } from "./chartHierarchySort";

const acc = (o: Partial<ChartAccountRow>): ChartAccountRow => ({
  code: o.code ?? "1",
  name: o.name ?? "n",
  type: o.type ?? "activo",
  parentCode: o.parentCode ?? null,
  level: o.level ?? 1,
});

describe("sortChartHierarchy", () => {
  it("ordena hermanos sin romper profundidad", () => {
    const accounts = [
      acc({ code: "11", name: "B", parentCode: null, level: 1 }),
      acc({ code: "1105", name: "C", parentCode: "11", level: 2 }),
      acc({ code: "12", name: "A", parentCode: null, level: 1 }),
    ];
    const sorted = sortChartHierarchy(accounts, { column: "name", dir: "asc" });
    expect(sorted.map((a) => a.code)).toEqual(["12", "11", "1105"]);
  });
});
describe("sortChartHierarchy (B4: ninguna cuenta desaparece al ordenar)", () => {
  // «5135» cuelga de «51», que no está en la lista (filtrada, borrada o no importada).
  const plan = [
    acc({ code: "1", name: "Activo", parentCode: null, level: 1, type: "activo" }),
    acc({ code: "1105", name: "Caja", parentCode: "11", level: 2, type: "activo" }),
    acc({ code: "11", name: "Disponible", parentCode: "1", level: 2, type: "activo" }),
    acc({ code: "5135", name: "Servicios", parentCode: "51", level: 2, type: "gasto" }),
    acc({ code: "513505", name: "Acueducto", parentCode: "5135", level: 3, type: "gasto" }),
    acc({ code: "4135", name: "Comercio", parentCode: "41", level: 2, type: "ingreso" }),
  ];
  const codes = (xs: ChartAccountRow[]) => xs.map((a) => a.code);

  it("cada columna y dirección conserva exactamente las mismas cuentas", () => {
    for (const column of ["code", "name", "type"] as const) {
      for (const dir of ["asc", "desc"] as const) {
        const out = sortChartHierarchy(plan, { column, dir });
        expect([...codes(out)].sort()).toEqual([...codes(plan)].sort());
      }
    }
  });

  it("las huérfanas van como raíces, ordenadas con ellas, y llevan debajo su descendencia", () => {
    const out = sortChartHierarchy(plan, { column: "name", dir: "asc" }, { locale: "es" });
    // Raíces por nombre: Activo, Comercio (huérfana), Servicios (huérfana).
    expect(codes(out)).toEqual(["1", "11", "1105", "4135", "5135", "513505"]);
  });

  it("un ciclo en los datos no cuelga ni pierde cuentas", () => {
    const cyc = [
      acc({ code: "A", name: "a", parentCode: "B" }),
      acc({ code: "B", name: "b", parentCode: "A" }),
      acc({ code: "C", name: "c", parentCode: null }),
    ];
    expect([...codes(sortChartHierarchy(cyc, { column: "name", dir: "desc" }))].sort()).toEqual(["A", "B", "C"]);
  });

  it("«Tipo» por la etiqueta visible, no por la clave interna (I4)", () => {
    const roots = [
      acc({ code: "4", name: "x", type: "ingreso" }),
      acc({ code: "5", name: "y", type: "gasto" }),
      acc({ code: "1", name: "z", type: "activo" }),
    ];
    const en: Record<string, string> = { ingreso: "Income", gasto: "Expense", activo: "Asset" };
    const out = sortChartHierarchy(roots, { column: "type", dir: "asc" }, { locale: "en", typeLabel: (k) => en[k]! });
    expect(codes(out)).toEqual(["1", "5", "4"]);
  });
});
