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