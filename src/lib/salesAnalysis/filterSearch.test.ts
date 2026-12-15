import { describe, expect, it } from "vitest";
import { matchesSearch, normalizeForSearch } from "./filterSearch";

describe("búsqueda de filtros", () => {
  it("ignora mayúsculas y tildes", () => {
    expect(normalizeForSearch("Café")).toBe("cafe");
    expect(matchesSearch("cafe", "Café con leche")).toBe(true);
    expect(matchesSearch("CAFE", "café")).toBe(true);
  });

  it("vacío muestra todo", () => {
    expect(matchesSearch("", "Limonada")).toBe(true);
    expect(matchesSearch("   ", "Limonada")).toBe(true);
  });
});