import { describe, expect, it } from "vitest";
import {
  cleanIngredientName,
  findIngredientCandidates,
  parseItemName,
  prepareCatalog,
  unacknowledgedStrongCandidates,
  type CatalogIngredient,
} from "./ingredientCandidates";

const item = (id: string, name: string, extra: Partial<CatalogIngredient> = {}): CatalogIngredient => ({
  id, name, measureKind: "count", ...extra,
});

describe("parseItemName", () => {
  it("separa medidas, empaque, códigos y núcleo", () => {
    const parsed = parseItemName("ANGELICA ZAPATA MALBEC 750ML CJ X 6 REF 204176");
    expect(parsed.tokens.map((t) => t.norm)).toEqual(["angelica", "zapata", "malbec"]);
    expect(parsed.measures.map((m) => [m.dim, m.base, m.pack])).toEqual([["volume", 750, false], ["count", 6, true]]);
    expect(parsed.numbers).toEqual([]);
  });
  it("entiende litros, kilos, libras, fracciones, porcentajes y años", () => {
    expect(parseItemName("LECHE 1,1 L").measures[0].base).toBe(1100);
    expect(parseItemName("ARROZ X 50KG").measures[0]).toMatchObject({ dim: "mass", base: 50_000, pack: true });
    expect(parseItemName("QUESO X LIBRA").measures).toEqual([]);
    expect(parseItemName("CARNE 2 LB").measures[0].base).toBe(1000);
    expect(parseItemName("ACEITE 1/2 L").measures[0].base).toBe(500);
    expect(parseItemName("CREMA 35%").measures[0]).toMatchObject({ dim: "percent", base: 35 });
    expect(parseItemName("RON 3 AÑOS").measures[0]).toMatchObject({ dim: "age", base: 3 });
  });
  it("marca subrecetas y negaciones", () => {
    expect(parseItemName("Sub Salsa Queso Azul").subrecipe).toBe(true);
    expect(parseItemName("MANTEQUILLA S/SAL").without).toEqual(["sal"]);
    expect(parseItemName("POLLO S/H").without).toEqual([]);
  });
});

describe("cleanIngredientName", () => {
  it("propone el núcleo con la medida del producto, sin empaque ni códigos", () => {
    expect(cleanIngredientName("ANGELICA ZAPATA MALBEC 750 ML")).toBe("Angelica zapata malbec 750 ml");
    expect(cleanIngredientName("ARROZ DIANA X 25 KG BULTO REF 204176")).toBe("Arroz diana");
    expect(cleanIngredientName("QSO MOZZ X 2.5KG")).toBe("Queso mozzarella");
    expect(cleanIngredientName("VASO DESECHABLE 7OZ CJ X 1000U")).toBe("Vaso desechable 7 oz");
    expect(cleanIngredientName("MANTEQUILLA S/SAL")).toBe("Mantequilla sin sal");
    expect(cleanIngredientName("TAPA PLASTICA 082")).toBe("Tapa plastica 082");
    expect(cleanIngredientName("   ")).toBe("");
  });
});

describe("findIngredientCandidates", () => {
  it("reproduce la queja: el mismo vino con otro nombre ya no se propone como nuevo", () => {
    const catalog = [item("vino", "Vino Angelica Zapata Malbec"), item("otro", "Ginebra Gordons")];
    const result = findIngredientCandidates("ANGELICA ZAPATA MALBEC 750 ML", catalog);
    expect(result.candidates[0]).toMatchObject({ id: "vino", strong: true });
  });

  it("un insumo archivado es candidato, marcado, y nunca se empareja solo", () => {
    const result = findIngredientCandidates("QUESO AZUL", [item("a", "Queso azul", { active: false })]);
    expect(result.candidates).toEqual([expect.objectContaining({ id: "a", active: false, sameCore: true })]);
    expect(result.auto).toBeNull();
  });

  it("dos insumos con el mismo núcleo (duplicado existente) no se emparejan solos", () => {
    const result = findIngredientCandidates("QUESO MOZZARELLA X KG", [item("a", "Queso mozzarella"), item("b", "Queso Mozzarella ")]);
    expect(result.auto).toBeNull();
    expect(result.candidates.map((c) => c.id).sort()).toEqual(["a", "b"]);
  });

  it("con tamaños distintos en el catálogo, solo empareja el que confirma la medida", () => {
    const catalog = [item("750", "Vino Malbec 750 ml"), item("375", "Vino Malbec 375 ml")];
    expect(findIngredientCandidates("VINO MALBEC 750ML", catalog).auto?.id).toBe("750");
    expect(findIngredientCandidates("VINO MALBEC", catalog).auto).toBeNull();
    // Un genérico con una variante de tamaño: el genérico no confirma el tamaño.
    const generic = [item("g", "Angelica Zapata Malbec"), item("375", "Angelica Zapata Malbec 375 ml")];
    const result = findIngredientCandidates("ANGELICA ZAPATA MALBEC 750 ML", generic);
    expect(result.auto).toBeNull();
    expect(result.candidates.find((c) => c.id === "375")?.conflicts).toEqual([
      { kind: "measure", catalog: "375 ml", text: "750 ml" },
    ]);
  });

  it("con la variante confirmada, empareja aunque exista la hermana", () => {
    const catalog = [item("e", "Leche entera"), item("d", "Leche deslactosada")];
    expect(findIngredientCandidates("LECHE ENTERA ALQUERIA 1100ML", catalog).auto?.id).toBe("e");
    expect(findIngredientCandidates("LECHE ALQUERIA 1100ML", catalog).auto).toBeNull();
  });

  it("palabras de más que el catálogo usa en otro insumo impiden el automático", () => {
    const catalog = [item("n", "Naranja"), item("j", "Jugo de mora")];
    const result = findIngredientCandidates("JUGO DE NARANJA 1L", catalog);
    expect(result.auto).toBeNull();
  });

  it("lo que el proveedor ya vende sube en la lista, sin emparejar solo", () => {
    const catalog = [item("a", "Tomate chonto"), item("b", "Tomate de árbol")];
    const plain = findIngredientCandidates("TOMATE", catalog);
    const withSupplier = findIngredientCandidates("TOMATE", catalog, { supplier: { ingredientIds: ["b"] } });
    expect(plain.auto).toBeNull();
    expect(withSupplier.auto).toBeNull();
    expect(withSupplier.candidates[0]).toMatchObject({ id: "b", reasons: expect.arrayContaining(["supplier_history"]) });
  });

  it("otro texto del mismo proveedor ya asociado es una pista, nunca un automático", () => {
    const catalog = [item("m", "Queso mozzarella"), item("x", "Servilleta")];
    const result = findIngredientCandidates("QSO MZLLA BLOQUE 2.5", catalog, {
      supplier: { aliases: [{ text: "QSO MZLLA BLOQUE", ingredientId: "m" }] },
    });
    expect(result.candidates[0]).toMatchObject({ id: "m", reasons: expect.arrayContaining(["supplier_alias"]) });
    expect(result.auto).toBeNull();
  });

  it("excluye lo pedido y limita la cantidad", () => {
    const catalog = Array.from({ length: 12 }, (_, i) => item(`q${i}`, `Queso ${["azul", "campesino", "costeño", "doble crema", "mozzarella", "parmesano", "cheddar", "crema", "paipa", "pera", "holandés", "sabana"][i]}`));
    const result = findIngredientCandidates("QUESO", catalog, { exclude: ["q0"] });
    expect(result.candidates.length).toBeLessThanOrEqual(5);
    expect(result.candidates.some((c) => c.id === "q0")).toBe(false);
  });

  it("los textos vacíos o solo con medidas no proponen nada", () => {
    expect(findIngredientCandidates("", [item("a", "Queso")]).candidates).toEqual([]);
    expect(findIngredientCandidates("750 ML X 6", [item("a", "Queso")]).candidates).toEqual([]);
  });

  it("responde rápido con un catálogo real (700 insumos × 40 líneas)", () => {
    const words = ["queso", "leche", "pollo", "res", "cerdo", "tomate", "cebolla", "papa", "arroz", "aceite", "vino", "ron", "vaso", "tapa", "bolsa", "jabon", "salsa", "crema", "harina", "azucar"];
    const extras = ["azul", "blanco", "rojo", "grande", "fresco", "entero", "light", "premium", "casero", "importado"];
    const catalog = prepareCatalog(Array.from({ length: 700 }, (_, i) =>
      item(`i${i}`, `${words[i % 20]} ${extras[(i * 7) % 10]} ${["", "750 ml", "1 kg", "x 12"][i % 4]} ${i}`)));
    const started = performance.now();
    for (let i = 0; i < 40; i++) findIngredientCandidates(`${words[i % 20].toUpperCase()} ${extras[i % 10].toUpperCase()} MARCA ${i} X 6`, catalog);
    expect(performance.now() - started).toBeLessThan(1500);
  });
});

describe("unacknowledgedStrongCandidates", () => {
  it("lo confirmado como distinto deja de bloquear; lo demás sigue", () => {
    const catalog = [item("a", "Queso mozzarella"), item("b", "Mozzarella bufala")];
    const strong = unacknowledgedStrongCandidates(["Queso mozarella"], catalog);
    expect(strong.map((c) => c.id)).toContain("a");
    expect(unacknowledgedStrongCandidates(["Queso mozarella"], catalog, ["a", "b"])).toEqual([]);
  });
  it("revisa el nombre nuevo y el texto de la factura", () => {
    const catalog = [item("v", "Vino Angelica Zapata Malbec")];
    expect(unacknowledgedStrongCandidates(["Tinto de la casa", "ANGELICA ZAPATA MALBEC 750 ML"], catalog).map((c) => c.id)).toEqual(["v"]);
    expect(unacknowledgedStrongCandidates(["Servilletas"], catalog)).toEqual([]);
  });
});
