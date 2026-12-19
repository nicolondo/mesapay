// Pasada final (2026-12-17): R1 y R2. Cada caso falla en 4d753974.
import { describe, expect, it } from "vitest";
import { findIngredientCandidates, similarNewEntries, type CatalogIngredient } from "./ingredientCandidates";
import { ingredientCreationGuard } from "./ingredientCreationGuard";

describe("R1 — la barrera reutiliza exactamente lo que el aviso da por fusionado", () => {
  it("«Limon» (peso), «LIMON» (unidades, distinto) y «Limón» (peso): dos insumos, no tres", async () => {
    const entries = [
      { name: "Limon", measureKind: "mass" as const },
      { name: "LIMON", measureKind: "count" as const, distinctFrom: [0] },
      { name: "Limón", measureKind: "mass" as const },
    ];
    expect(similarNewEntries(entries)).toEqual([]);
    const tx = { $executeRaw: async () => 0, ingredient: { findMany: async () => [] } };
    const guard = await ingredientCreationGuard(tx as never, "r1");
    const ids: string[] = [];
    entries.forEach((e, i) => {
      const reused = guard.sameAsCreated(e.name, e.measureKind);
      if (reused) ids.push(reused);
      else { guard.remember({ id: `new-${i}`, name: e.name, measureKind: e.measureKind }); ids.push(`new-${i}`); }
    });
    expect(ids).toEqual(["new-0", "new-1", "new-0"]);
  });
});

describe("R2 — plural de vocal tónica + «es»: «parece el mismo · singular o plural»", () => {
  const cat = (name: string): CatalogIngredient[] => [{ id: "x", name, measureKind: "count" }];
  it.each([["Ají", "AJÍES"], ["Ají amarillo", "AJÍES AMARILLOS"], ["Maní", "MANÍES"], ["Bambú", "BAMBÚES"], ["Rubí", "RUBÍES"]])(
    "«%s» ~ «%s»", (name, text) => {
      const r = findIngredientCandidates(text, cat(name));
      expect(r.auto).toBeNull();
      expect(r.candidates[0]).toMatchObject({ id: "x", strong: true, looksSame: true });
      expect(r.candidates[0].reasons).toContain("plural");
    });
});
