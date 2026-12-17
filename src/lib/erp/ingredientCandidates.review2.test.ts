// Re-verificación (2026-12-17): N1, N2 y N3. Cada caso falla en 6b2095d8.
import { describe, expect, it } from "vitest";
import { findIngredientCandidates, parseItemName, similarNewEntries, type CatalogIngredient } from "./ingredientCandidates";

const cat = (names: string[]): CatalogIngredient[] => names.map((name, i) => ({ id: `id-${i}`, name, measureKind: "count" }));
const top = (text: string, names: string[]) => findIngredientCandidates(text, cat(names));

describe("N2 — el automático es literal: sin raíces ni plurales", () => {
  it.each([
    ["Agua Bote", "Agua Bot"], ["Leche Lite", "Leche Lit"], ["Salsa Mole", "Salsa Mol"], ["Vino Rosé", "Vino Ros"],
    ["Pan de Paté", "Pan de Pat"], ["Té Mate", "Té Mat"], ["Café", "Caf"],
    ["Papa", "PAPAS"], ["Tomate", "TOMATES"], ["Sal", "SALES"], ["Huevo AA", "HUEVOS AA"], ["Pringle", "PRINGLES"],
  ])("«%s» frente a «%s»: nunca automático", (name, text) => {
    expect(top(text, [name]).auto).toBeNull();
  });
  it.each([["Papa", "PAPAS"], ["Tomate", "TOMATES"], ["Sal", "SALES"], ["Carne molida", "CARNES MOLIDAS"], ["Nuez", "NUECES"], ["Dulce de leche", "DULCES DE LECHE"]])(
    "singular/plural: «%s» y «%s» parecen el mismo y lo dicen", (name, text) => {
      const c = top(text, [name]).candidates[0];
      expect(c).toMatchObject({ strong: true, looksSame: true, sameCore: false });
      expect(c.reasons).toContain("plural");
    });
  it("una abreviatura que se parece a una palabra no es «singular/plural»", () => {
    const c = top("AGUA BOT", ["Agua Bote"]).candidates[0];
    expect(c?.reasons ?? []).not.toContain("plural");
  });
  it("palabras vacías: solo artículos y «de»; «x», «por», «y», «en» cuentan", () => {
    const same = (a: string, b: string) => parseItemName(a).identity === parseItemName(b).identity;
    expect(same("Crema de leche", "CREMA LECHE")).toBe(true);
    expect(same("La Mora", "MORA")).toBe(true);
    expect(same("Mora x kg", "MORA X KG")).toBe(true);
    expect(same("Huevo x 30", "HUEVO 30")).toBe(false);
    expect(same("Caja por 12", "CAJA 12")).toBe(false);
    expect(same("Atún en aceite", "ATUN ACEITE")).toBe(false);
    expect(same("Ron y cola", "RON COLA")).toBe(false);
    expect(same("Bolsa 90x110", "BOLSA 90 110")).toBe(false);
  });
});

describe("N1 — fracciones y caracteres de compatibilidad", () => {
  it("«½» es «1/2», nunca «1 2» ni «2 L»", () => {
    expect(top("LECHE 1 2 L", ["Leche ½ L"]).auto).toBeNull();
    expect(top("LECHE 1/2 L", ["Leche ½ L"]).auto?.name).toBe("Leche ½ L");
    expect(parseItemName("Leche ½ L").tokens.map((t) => t.key)).toEqual(["leche", "volume:500"]);
    expect(top("CREMA 3/4 L", ["Crema ¾ L"]).auto?.name).toBe("Crema ¾ L");
  });
  it.each([
    ["Harina 1 kg", "HARINA 1㎏"], ["Agua 500 ml", "AGUA 500㎖"], ["Harina 1 kg", "ＨＡＲＩＮＡ １ ＫＧ"],
    ["Coﬁ cafe", "COFI CAFE"], ["Papel 10 m2", "PAPEL 10 m²"],
  ])("«%s» = «%s» (misma escritura tras normalizar)", (name, text) => {
    expect(top(text, [name]).auto?.name).toBe(name);
  });
});

describe("N3 — bordes de «¿uno solo o dos?»", () => {
  it("mismo nombre exacto con otra unidad: no se puede marcar como dos (la base exige nombre único)", () => {
    expect(similarNewEntries([
      { name: "Limon tahiti", measureKind: "mass" },
      { name: "Limon tahiti", measureKind: "count", distinctFrom: [0] },
    ])).toEqual([{ index: 1, otherIndex: 0, sameName: true, exactName: true }]);
  });
  it("con tres líneas no vuelve a preguntar contra una que ya se fusionó con otra comparada", () => {
    expect(similarNewEntries([
      { name: "Limon tahiti", measureKind: "mass" },
      { name: "LIMON TAHITI", measureKind: "mass" },
      { name: "Limon taiti", measureKind: "mass", distinctFrom: [0] },
    ])).toEqual([]);
  });
});
