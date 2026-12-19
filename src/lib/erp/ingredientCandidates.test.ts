import { describe, expect, it } from "vitest";
import {
  phoneticKey,
  cleanIngredientName,
  findIngredientCandidates,
  parseItemName,
  prepareCatalog,
  stemWord,
  unacknowledgedStrongCandidates,
  type CatalogIngredient,
} from "./ingredientCandidates";

const item = (id: string, name: string, extra: Partial<CatalogIngredient> = {}): CatalogIngredient => ({
  id, name, measureKind: "count", ...extra,
});
const kinds = (text: string) => parseItemName(text).tokens.map((t) => `${t.kind}:${t.key}`);

describe("parseItemName", () => {
  it("separa palabras, medidas, presentación, códigos y ruido del proveedor", () => {
    expect(kinds("ANGELICA ZAPATA MALBEC 750ML CJ X 6 REF 204176")).toEqual([
      "word:angelica", "word:zapata", "word:malbec", "measure:volume:750", "pack:pack:6",
    ]);
    expect(kinds("Old Parr 12A Bot")).toEqual(["word:old", "word:parr", "measure:age:12", "pres:botella"]);
    expect(kinds("PORTACOMIDA C1")).toEqual(["word:portacomida", "code:c1"]);
    expect(kinds("CONTENEDOR J-1")).toEqual(["word:contenedor", "code:j1"]);
    expect(kinds("Salsa B.B.Q.")).toEqual(["word:salsa", "word:bbq"]);
    expect(kinds("AGUA S.PELLEGRINO")).toEqual(["word:agua", "word:san", "word:pellegrino"]);
    expect(kinds("MANTEQUILLA S/SAL")).toEqual(["word:mantequilla", "word:sin-sal"]);
    expect(kinds("TAPA PLASTICA 083 (CJ X 325U)")).toEqual(["word:tapa", "word:plastica", "num:83", "pack:pack:325"]);
    expect(kinds("Mora x kg")).toEqual(["word:mora"]);
  });
  it("solo quita el plural simple: nunca funde palabras distintas", () => {
    expect(stemWord("limones")).toBe("limon");
    expect(stemWord("papas")).toBe("papa");
    expect(stemWord("nueces")).toBe(stemWord("nuez"));
    for (const [a, b] of [["pulpa", "pulpo"], ["mora", "moro"], ["pera", "perro"], ["posta", "pasta"]]) {
      expect(stemWord(a)).not.toBe(stemWord(b));
    }
  });
  it("la llave del automático incluye todo lo escrito (también el empaque)", () => {
    expect(parseItemName("Mora x kg").identity).toBe(parseItemName("MORA X KG").identity);
    expect(parseItemName("Limón Tahití").identity).toBe(parseItemName("LIMON TAHITI").identity);
    // Literal: el plural ya no es el mismo nombre (sale «parece el mismo»).
    expect(parseItemName("Limones Tahití").identity).not.toBe(parseItemName("LIMÓN TAHITI").identity);
    expect(parseItemName("Vino 750ml").identity).toBe(parseItemName("VINO 750 ML").identity);
    expect(parseItemName("Huevo x 15").identity).not.toBe(parseItemName("Huevo x 30").identity);
    expect(parseItemName("Mora").identity).not.toBe(parseItemName("Mora x kg").identity);
    expect(parseItemName("Carne molida de res").identity).not.toBe(parseItemName("Carne de res molida").identity);
  });
});

describe("cleanIngredientName", () => {
  it("propone el nombre sin el empaque del proveedor ni códigos largos", () => {
    expect(cleanIngredientName("ANGELICA ZAPATA MALBEC 750 ML")).toBe("Angelica Zapata Malbec 750 ml");
    expect(cleanIngredientName("ARROZ DIANA X 25 KG BULTO REF 204176")).toBe("Arroz Diana 25 kg");
    expect(cleanIngredientName("QSO MOZZ X 2.5KG")).toBe("Queso mozzarella 2.5 kg");
    expect(cleanIngredientName("VASO DESECHABLE 7OZ CJ X 1000U")).toBe("Vaso Desechable 7 oz");
    expect(cleanIngredientName("MANTEQUILLA S/SAL")).toBe("Mantequilla sin Sal");
    expect(cleanIngredientName("TAPA PLASTICA 082 (CJX500U)")).toBe("Tapa Plastica 082");
    expect(cleanIngredientName("   ")).toBe("");
  });
});

describe("regla de automático", () => {
  it("solo con el mismo nombre normalizado, un único insumo y activo", () => {
    expect(findIngredientCandidates("MORA X KG", [item("m", "Mora x kg")]).auto?.id).toBe("m");
    expect(findIngredientCandidates("LIMON TAHITI", [item("l", "Limón tahití")]).auto?.id).toBe("l");
    // Singular/plural: «parece el mismo», nunca solo.
    expect(findIngredientCandidates("LIMONES TAHITI", [item("l", "Limón tahití")])).toMatchObject({
      auto: null, candidates: [{ id: "l", looksSame: true, reasons: ["plural"] }],
    });
    // Abreviatura, errata, palabra de más o de menos, orden distinto: por decidir.
    for (const [name, text] of [
      ["Queso mozzarella", "QSO MOZZ"], ["Mozzarella", "MOZARELLA"], ["Leche entera", "LECHE ENTERA ALQUERIA"],
      ["Angelica Zapata Malbec", "ANGELICA ZAPATA MALBEC 750 ML"], ["Carne molida de res", "CARNE DE RES MOLIDA"],
      ["Huevo x 30", "HUEVO X 15"], ["Agua Hatsu", "Agua Hatsu con Gas"],
    ]) {
      const result = findIngredientCandidates(text, [item("x", name)]);
      expect(result.auto, `${text} no debe emparejarse solo con ${name}`).toBeNull();
      expect(result.candidates[0]?.id).toBe("x");
    }
  });
  it("un archivado o un nombre repetido en el catálogo nunca se emparejan solos", () => {
    const archived = findIngredientCandidates("EMILIO MORO", [item("e", "Emilio Moro", { active: false })]);
    expect(archived.auto).toBeNull();
    expect(archived.candidates[0]).toMatchObject({ id: "e", active: false, sameCore: true, looksSame: true });
    const twice = findIngredientCandidates("QUESO AZUL", [item("a", "Queso azul"), item("b", "QUESO AZUL")]);
    expect(twice.auto).toBeNull();
    expect(twice.candidates.map((c) => c.id).sort()).toEqual(["a", "b"]);
  });
});

describe("diferencias legibles", () => {
  it("medida, edad, presentación, código y palabras de un solo lado", () => {
    const c = (text: string, name: string) => findIngredientCandidates(text, [item("x", name), item("y", "Servilleta de mesa")]).candidates[0];
    expect(c("Aguardiente Azul Media", "Aguardiente Azul Bot").conflicts).toEqual([{ kind: "presentation", catalog: "botella", text: "media" }]);
    expect(c("Old Parr 18 Años Bot", "Old Parr 12A Bot").conflicts).toEqual([{ kind: "measure", catalog: "12 años", text: "18 años" }]);
    expect(c("Vino Malbec 750ML", "Vino Malbec 375 ml").conflicts).toEqual([{ kind: "measure", catalog: "375 ml", text: "750 ml" }]);
    expect(c("TAPA PLASTICA 083", "Tapa plástica 082").conflicts).toEqual([{ kind: "number", catalog: "082", text: "083" }]);
    expect(c("Angelica Zapata Malbec 750 ML", "Vino Angelica Zapata Malbec").conflicts).toEqual([
      { kind: "extra_text", words: ["750 ml"] }, { kind: "extra_catalog", words: ["Vino"] },
    ]);
    expect(c("QUESO AZUL", "Sub Salsa Queso Azul")?.conflicts ?? [{ kind: "subrecipe" }]).toContainEqual({ kind: "subrecipe" });
  });
  it("«parece el mismo» solo si no hay ninguna diferencia", () => {
    const same = findIngredientCandidates("SYROPE DE FRUTOS ROJOS", [item("s", "Sirope de Frutos Rojos")]).candidates[0];
    expect(same).toMatchObject({ looksSame: true, conflicts: [] });
    const variant = findIngredientCandidates("Agua Hatsu con Gas", [item("a", "Agua Hatsu")]).candidates[0];
    expect(variant).toMatchObject({ looksSame: false, conflicts: [{ kind: "extra_text", words: ["Gas"] }] });
  });
});

describe("parecido", () => {
  it("las palabras comunes del catálogo no bastan para un candidato fuerte", () => {
    const catalog = prepareCatalog([
      item("bbq", "Salsa B.B.Q."), item("s1", "Salsa de tomate"), item("s2", "Salsa rosada"), item("s3", "Salsa tártara"),
      item("s4", "Salsa de ajo"), item("s5", "Salsa negra"), item("agua", "Agua pet x 500ml"), item("a1", "Agua con gas"),
      item("a2", "Agua tónica"), item("a3", "Agua sin gas"), item("a4", "Agua de coco"),
    ]);
    expect(findIngredientCandidates("Salsa Soya", catalog).candidates.some((c) => c.strong)).toBe(false);
    expect(findIngredientCandidates("Atún Lomitos Agua", catalog).candidates).toEqual([]);
  });
  it("pulpa no es pulpo, pera no es perro, tapa no abrevia tapaboca", () => {
    expect(findIngredientCandidates("Pulpa Mango", [item("p", "Pulpo x Kg")]).candidates).toEqual([]);
    expect(findIngredientCandidates("Pan Perro Bimbo", [item("p", "PERA")]).candidates).toEqual([]);
    expect(findIngredientCandidates("TAPA PLASTICA 082", [item("t", "Tapaboca Plástico"), item("u", "Tapa 3 divisiones")])
      .candidates.some((c) => c.id === "t")).toBe(false);
  });
  it("abreviaturas, prefijos, palabras pegadas y erratas largas proponen, sin emparejar", () => {
    const first = (text: string, name: string) => {
      const r = findIngredientCandidates(text, [item("x", name), item("y", "Servilleta de mesa")]);
      return { id: r.candidates[0]?.id, auto: r.auto };
    };
    expect(first("ROSALEDA TTO CABERNET SAUVIG 750ML", "Rosaleda Cabernet Sauvignon")).toEqual({ id: "x", auto: null });
    expect(first("MIL976 AGUA TONICA 4PACK PINK", "Mil 976 Tónica")).toEqual({ id: "x", auto: null });
    expect(first("COCACOLA 400ML", "Coca-Cola 400 ml")).toEqual({ id: "x", auto: null });
    expect(first("Agua San Peregrino", "AGUA S.PELLEGRINO VIDRIO 505 ML")).toEqual({ id: "x", auto: null });
    expect(first("Monkey Gin", "Ginebra Monkey 47 500ml")).toEqual({ id: "x", auto: null });
  });
  it("lo que el proveedor ya vende o ya facturó con otro texto sube, sin emparejar solo", () => {
    const catalog = [item("a", "Queso mozzarella"), item("b", "Queso mozzarella bufala")];
    const withSupplier = findIngredientCandidates("QSO MZLLA BLOQUE 2.5", catalog, {
      supplier: { aliases: [{ text: "QSO MZLLA BLOQUE", ingredientId: "b" }] },
    });
    expect(withSupplier.auto).toBeNull();
    expect(withSupplier.candidates[0]).toMatchObject({ id: "b", reasons: expect.arrayContaining(["supplier_alias"]) });
  });
  it("excluye lo pedido, limita la cantidad y no propone nada con textos vacíos", () => {
    const catalog = Array.from({ length: 12 }, (_, i) => item(`q${i}`, `Queso costeño ${i + 1}`));
    const result = findIngredientCandidates("QUESO COSTEÑO", catalog, { exclude: ["q0"] });
    expect(result.candidates.length).toBeLessThanOrEqual(5);
    expect(result.candidates.some((c) => c.id === "q0")).toBe(false);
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
  it("los fuertes con o sin diferencias bloquean hasta confirmarlos como distintos", () => {
    const catalog = [item("a", "Queso mozzarella"), item("v", "Vino Malbec 375 ml")];
    expect(unacknowledgedStrongCandidates(["Queso Mozzarela"], catalog).map((c) => c.id)).toEqual(["a"]);
    expect(unacknowledgedStrongCandidates(["Vino Malbec 750 ml"], catalog).map((c) => c.id)).toEqual(["v"]);
    expect(unacknowledgedStrongCandidates(["Queso Mozzarela"], catalog, ["a"])).toEqual([]);
  });
  it("revisa el nombre nuevo y el texto de la factura", () => {
    const catalog = [item("v", "Vino Angelica Zapata Malbec")];
    expect(unacknowledgedStrongCandidates(["Tinto de la casa", "VINO ANGELICA ZAPATA MALBEC"], catalog).map((c) => c.id)).toEqual(["v"]);
    expect(unacknowledgedStrongCandidates(["Servilletas"], catalog)).toEqual([]);
  });
});

describe("misma palabra por sonido y erratas", () => {
  it("la clave por sonido iguala h muda, dobles, z/s/c, b/v, y/i, ll, qu/k, g/j", () => {
    for (const [a, b] of [["taiti", "tahiti"], ["has", "hass"], ["mozarella", "mozzarella"], ["syrope", "sirope"],
      ["cebiche", "ceviche"], ["queque", "keke"], ["jengibre", "gengibre"], ["yuca", "iuca"]]) {
      expect(phoneticKey(a), `${a} = ${b}`).toBe(phoneticKey(b));
    }
    expect(phoneticKey("pulpa")).not.toBe(phoneticKey("pulpo"));
  });
  it("«LIMON TAITI» es «LIMON TAHITI» escrito distinto: fuerte, parece el mismo, nunca automático", () => {
    const r = findIngredientCandidates("LIMON TAITI", [item("l", "LIMON TAHITI"), item("b", "LIMON TAHITI BAR")]);
    expect(r.auto).toBeNull();
    expect(r.candidates[0]).toMatchObject({ id: "l", strong: true, looksSame: true, reasons: expect.arrayContaining(["spelling"]) });
  });
  it("no funde homófonos distintos ni dos palabras que el catálogo ya usa cada una", () => {
    expect(findIngredientCandidates("VASO", [item("b", "Baso")]).candidates).toEqual([]);
    expect(findIngredientCandidates("CAZA", [item("c", "Casa")]).candidates).toEqual([]);
    const established = [item("a", "Kola Roman"), item("b", "Kola Hipinto"), item("c", "Cola Postobon"), item("d", "Cola light")];
    expect(findIngredientCandidates("KOLA", established).candidates.map((c) => c.id).sort()).toEqual(["a", "b"]);
  });
  it("erratas: una letra en palabras de 5+, dos en las de 9+; nunca en las cortas", () => {
    expect(findIngredientCandidates("NARAJA COMUN", [item("n", "Naranja comun")]).candidates[0]?.id).toBe("n");
    expect(findIngredientCandidates("CHAMPINOÑES PORTOBELO", [item("c", "Champiñones Portobello")]).candidates[0]?.id).toBe("c");
    expect(findIngredientCandidates("CERVEZA", [item("c", "Cereza")]).candidates).toEqual([]);
  });
});

describe("mismo tipo de producto (débil)", () => {
  it("la palabra principal poco común propone, débil, hasta 5", () => {
    const catalog = [item("r", "Huevo Rojo"), item("c", "Claras de Huevo"), item("x", "Servilleta de mesa")];
    const r = findIngredientCandidates("HUEVOS AA X 30", catalog);
    expect(r.candidates.map((c) => c.id)).toEqual(["r"]);
    expect(r.candidates[0]).toMatchObject({ strong: false, looksSame: false, reasons: ["same_kind"] });
    const many = [
      ...["de lujo", "flia 550u", "elite 24x24", "elite 33x33", "coctel"].map((w, i) => item(`s${i}`, `Servilleta ${w}`)),
      ...["Queso campesino", "Arroz blanco", "Pan tajado", "Leche entera"].map((name, i) => item(`o${i}`, name)),
    ];
    const r2 = findIngredientCandidates("SERVILLETAS FAMILIA X 300", many);
    expect(r2.candidates).toHaveLength(5);
    expect(r2.candidates.every((c) => c.id.startsWith("s") && !c.strong)).toBe(true);
  });
  it("con una palabra principal muy común solo si coincide otra más", () => {
    const salsas = Array.from({ length: 8 }, (_, i) => item(`s${i}`, `Salsa casera${i}`));
    expect(findIngredientCandidates("SALSA SOYA", salsas).candidates).toEqual([]);
    expect(unacknowledgedStrongCandidates(["HUEVOS AA X 30"], [item("r", "Huevo Rojo")])).toEqual([]);
  });
});
