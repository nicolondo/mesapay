import { describe, expect, it } from "vitest";
import {
  ENTRIES_IN_MEMORY_SORT_MAX,
  entriesPrismaOrderBy,
  entrySortUsesInMemory,
  parseEntrySort,
} from "./entriesSort";

describe("entriesPrismaOrderBy", () => {
  it("mapea columnas de BD con desempate por id", () => {
    expect(entriesPrismaOrderBy({ column: "date", dir: "asc" })).toEqual([
      { date: "asc" },
      { id: "asc" },
    ]);
    expect(entriesPrismaOrderBy({ column: "voucher", dir: "desc" })[0]).toEqual({
      voucherNumber: { sort: "desc", nulls: "last" },
    });
  });
});

describe("entrySortUsesInMemory", () => {
  it("solo total va en memoria", () => {
    expect(entrySortUsesInMemory({ column: "total", dir: "asc" })).toBe(true);
    expect(entrySortUsesInMemory({ column: "date", dir: "asc" })).toBe(false);
    expect(entrySortUsesInMemory(null)).toBe(false);
  });
});

describe("parseEntrySort", () => {
  it("columna desconocida → default", () => {
    expect(parseEntrySort(new URLSearchParams("sort=evil"))).toBeNull();
  });
});

describe("ENTRIES_IN_MEMORY_SORT_MAX", () => {
  it("documentado", () => {
    expect(ENTRIES_IN_MEMORY_SORT_MAX).toBe(5_000);
  });
});