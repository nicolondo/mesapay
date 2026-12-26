import { describe, expect, it } from "vitest";
import { findIngredientCandidates, type CatalogIngredient } from "./ingredientCandidates";
import type { InvoiceReviewLine } from "./invoiceReviewLine";
import { applyInvoiceSupplierMatch } from "./invoiceReviewAlias";
import {
  confirmNewBlock,
  distinctNewIngredients,
  inNewBlock,
  returnSimilarToBlock,
  markDistinctLines,
  newBlockReady,
  sameAsLine,
  similarNewLines,
  acknowledgeDistinct,
  applyAiDecision,
  applyServerSimilar,
  chooseCandidate,
  confirmNewIngredient,
  newNameWarnings,
  reopenDecision,
  undecidedLines,
} from "./invoiceReviewDecision";

const catalog: CatalogIngredient[] = [
  { id: "wine", name: "Vino Angelica Zapata Malbec", measureKind: "count" },
  { id: "small", name: "Angelica Zapata Malbec 375 ml", measureKind: "count" },
  { id: "cheese", name: "Queso mozzarella", measureKind: "mass" },
  { id: "old", name: "Queso azul", measureKind: "mass", active: false },
];
const source = "ANGELICA ZAPATA MALBEC 750 ML";
const search = findIngredientCandidates(source, catalog);

function line(overrides: Partial<InvoiceReviewLine> = {}): InvoiceReviewLine {
  return {
    key: 1, sourceLineIndex: 0, sourceDescription: source, ingredientId: null, ingredientName: search.cleanName,
    measureKind: "count", suggestedPresentation: null, qtyMode: "direct", presentations: "1", qty: "6", unit: "un",
    cost: "390000", amountKind: "line", taxBasis: "net", taxPct: 19, taxAmount: "", incAmount: "",
    lowConfidence: false, readUnit: "und", readQty: 6,
    candidates: search.candidates, pendingDecision: true, ...overrides,
  };
}

describe("decisión de una línea por decidir", () => {
  it("los parecidos salen en el orden del buscador, con la variante marcada", () => {
    expect(search.candidates.map((c) => c.id)).toEqual(["wine", "small"]);
    expect(search.candidates[1].conflicts).toEqual([{ kind: "measure", catalog: "375 ml", text: "750 ml" }]);
  });

  it("«es este» usa el existente, lo recuerda para el proveedor y deja de bloquear", () => {
    const chosen = chooseCandidate(line(), catalog[0] as { id: string; name: string; measureKind: "count" });
    expect(chosen).toMatchObject({ ingredientId: "wine", pendingDecision: false, rememberMatch: true, manuallySelected: true });
    expect(undecidedLines([chosen], catalog)).toEqual([]);
  });

  it("«es nuevo» confirma como distintos los parecidos que vio y propone el nombre limpio", () => {
    const fresh = confirmNewIngredient(line(), search.cleanName);
    expect(fresh).toMatchObject({
      ingredientId: null, ingredientName: "Angelica Zapata Malbec 750 ml", confirmedNew: true, pendingDecision: false,
      acknowledgedIds: ["wine", "small"], rememberMatch: false,
    });
    expect(newNameWarnings(fresh, catalog)).toEqual([]);
    expect(undecidedLines([fresh], catalog)).toEqual([]);
  });

  it("un nombre nuevo editado que se parece a OTRO insumo vuelve a avisar hasta confirmarlo", () => {
    const edited = { ...confirmNewIngredient(line(), search.cleanName), ingredientName: "Queso mozarela" };
    expect(newNameWarnings(edited, catalog).map((c) => c.id)).toEqual(["cheese"]);
    expect(undecidedLines([edited], catalog)).toHaveLength(1);
    const ok = acknowledgeDistinct(edited, ["cheese"]);
    expect(newNameWarnings(ok, catalog)).toEqual([]);
  });

  it("una línea nueva sin parecidos no bloquea; un nombre exacto existente tampoco (se reutiliza)", () => {
    const plain = line({ pendingDecision: false, candidates: [], sourceDescription: "BOLSA BASURA", ingredientName: "Bolsa basura" });
    expect(undecidedLines([plain], catalog)).toEqual([]);
    expect(newNameWarnings({ ...plain, ingredientName: "Queso mozzarella" }, catalog)).toEqual([]);
    expect(newNameWarnings(plain, null)).toEqual([]);
  });

  it("volver a los parecidos deshace «es nuevo»", () => {
    const back = reopenDecision(confirmNewIngredient(line(), search.cleanName));
    expect(back).toMatchObject({ pendingDecision: true, confirmedNew: false, acknowledgedIds: [], ingredientId: null });
  });

  it("el servidor encontró un parecido nuevo: la línea vuelve a por decidir con ese candidato", () => {
    const fresh = confirmNewIngredient(line(), search.cleanName);
    const extra = { ...search.candidates[0], id: "other-tab", name: "Angelica Zapata Malbec" };
    const back = applyServerSimilar(fresh, [extra]);
    expect(back).toMatchObject({ pendingDecision: true, confirmedNew: false, acknowledgedIds: [] });
    expect(back.candidates?.map((c) => c.id)).toEqual(["wine", "small", "other-tab"]);
  });
});

describe("recomendación de la IA en la pantalla", () => {
  const ai = (overrides = {}) => ({
    sourceLineIndex: 0, verdict: "same" as const, ingredientId: "wine", confidence: "high" as const, reason: "Mismo vino.", ...overrides,
  });

  it("la IA nunca empareja: solo marca y sube su sugerido, aunque esté muy segura", () => {
    const suggested = applyAiDecision(line(), ai({ ingredientId: "small" }));
    expect(suggested).toMatchObject({ ingredientId: null, pendingDecision: true, aiSuggestion: { ingredientId: "small" } });
    expect(suggested.candidates?.map((c) => c.id)).toEqual(["small", "wine"]);
    expect(suggested.rememberMatch).toBeFalsy();
  });

  it("una variante o «ninguno» no se sube; un candidato ajeno a la línea se ignora", () => {
    expect(applyAiDecision(line(), ai({ verdict: "different_variant", ingredientId: "small" })).candidates?.map((c) => c.id))
      .toEqual(["wine", "small"]);
    expect(applyAiDecision(line(), ai({ ingredientId: "cheese" }))).toMatchObject({ ingredientId: null, aiSuggestion: null });
  });

  it("nunca pisa lo que una persona ya decidió ni otra línea", () => {
    const chosen = chooseCandidate(line(), { id: "small", name: "Angelica Zapata Malbec 375 ml", measureKind: "count" });
    expect(applyAiDecision(chosen, ai())).toBe(chosen);
    const other = line({ sourceLineIndex: 4 });
    expect(applyAiDecision(other, ai())).toBe(other);
  });

  it("cambiar de proveedor recalcula los parecidos de lo no decidido, y respeta «es nuevo»", () => {
    const pending = line();
    const rematched = applyInvoiceSupplierMatch(pending, {
      ingredient: { kind: "matched", ingredient: { id: "wine", name: "Vino Angelica Zapata Malbec", measureKind: "count" } },
      matchSource: "alias", decision: "auto", candidates: search.candidates,
    });
    expect(rematched).toMatchObject({ ingredientId: "wine", pendingDecision: false, matchSource: "alias" });
    const fresh = confirmNewIngredient(line(), search.cleanName);
    expect(applyInvoiceSupplierMatch(fresh, { ingredient: { kind: "suggest_create", name: "x" }, decision: "decide" })).toBe(fresh);
  });
});

describe("bloque «N insumos nuevos por crear»", () => {
  const fresh = (key: number, name: string, overrides: Partial<InvoiceReviewLine> = {}) =>
    line({ key, ingredientName: name, pendingDecision: false, candidates: [], sourceDescription: name.toUpperCase(), ...overrides });

  it("una línea nueva sin parecidos va al bloque y nada se crea sin confirmarla", () => {
    const l = fresh(1, "Bolsa basura negra 90x110");
    expect(inNewBlock(l)).toBe(true);
    expect(inNewBlock({ ...l, confirmedNew: true })).toBe(false);
    expect(inNewBlock({ ...l, pendingDecision: true })).toBe(false);
    expect(inNewBlock({ ...l, ingredientId: "x" })).toBe(false);
  });

  it("«Crear estos N insumos» confirma las del bloque con nombre y da por vistos sus «mismo tipo»", () => {
    const kind = { ...search.candidates[0], id: "huevo", name: "Huevo Rojo", reasons: ["same_kind" as const], strong: false };
    const lines = [fresh(1, "Huevos aa", { candidates: [kind] }), fresh(2, ""), fresh(3, "Lomo de res"), line({ key: 4 })];
    const next = confirmNewBlock(lines, new Set([1, 2, 3, 4]));
    expect(next.map((l) => !!l.confirmedNew)).toEqual([true, false, true, false]);
    expect(next[0].acknowledgedIds).toEqual(["huevo"]);
    // La línea por decidir no se confirma desde el bloque.
    expect(next[3].pendingDecision).toBe(true);
  });

  it("dos líneas nuevas parecidas: «es uno solo» o «son dos distintos» resuelve el par", () => {
    const a = fresh(1, "Limon tahiti", { measureKind: "mass" });
    const b = fresh(2, "Limon taiti", { measureKind: "mass" });
    const c = fresh(3, "Toalla de cocina");
    expect(similarNewLines([a, b, c])).toEqual([{ a: 1, b: 2, sameName: false, exactName: false }]);
    expect(newBlockReady([a, b, c], catalog).map((l) => l.key)).toEqual([3]);
    const one = sameAsLine(b, a);
    expect(one).toMatchObject({ ingredientName: "Limon tahiti", measureKind: "mass", ingredientId: null });
    expect(similarNewLines([a, one, c])).toEqual([]);
    const two = markDistinctLines(b, 1);
    expect(similarNewLines([a, two, c])).toEqual([]);
    expect(newBlockReady([a, two, c], catalog).map((l) => l.key)).toEqual([1, 2, 3]);
    // El mismo nombre con otra medida también es un par (no se fusiona solo).
    expect(similarNewLines([a, fresh(4, "LIMON TAHITI", { measureKind: "count" })])).toEqual([{ a: 1, b: 4, sameName: true, exactName: false }]);
  });
});

describe("conteo y pares de insumos nuevos en la revisión", () => {
  const nueva = (key: number, ingredientName: string, overrides: Partial<InvoiceReviewLine> = {}) =>
    line({ key, ingredientName, sourceDescription: ingredientName.toUpperCase(), candidates: [], pendingDecision: false, ...overrides });

  it("cuenta insumos distintos: dos líneas «uno solo» crean uno, sin importar mayúsculas ni tildes", () => {
    expect(distinctNewIngredients([
      nueva(1, "Aguardiente sin Azucar 750 ml"), nueva(2, "Aguardiente sin azúcar 750 ml"), nueva(3, "Sal marina"),
    ])).toBe(2);
    // Misma palabra con otra medida: son dos insumos.
    expect(distinctNewIngredients([nueva(1, "Sal", { measureKind: "mass" }), nueva(2, "Sal", { measureKind: "count" })])).toBe(2);
    // Un nombre vacío no se junta con otro vacío: cada uno es un pendiente.
    expect(distinctNewIngredients([nueva(1, ""), nueva(2, " ")])).toBe(2);
  });

  it("una línea ya confirmada que al renombrarla se parece a otra nueva vuelve al bloque", () => {
    const pimienta = nueva(1, "Pimienta Guayabita", { confirmedNew: true });
    const aceite = nueva(2, "Pimienta Guayavita", { confirmedNew: true });
    const vueltas = returnSimilarToBlock([pimienta, aceite]);
    expect(vueltas.map(inNewBlock)).toEqual([false, true]);
    expect(similarNewLines(vueltas)).toHaveLength(1);
    // Sin pares, devuelve las mismas líneas (sin trabajo para React).
    const sinPar = [pimienta, nueva(2, "Aceite de girasol", { confirmedNew: true })];
    expect(returnSimilarToBlock(sinPar)).toBe(sinPar);
    // Un par que ya está en el bloque no se toca.
    const enBloque = [nueva(1, "Pimienta Guayabita"), nueva(2, "Pimienta Guayavita")];
    expect(returnSimilarToBlock(enBloque)).toBe(enBloque);
  });
});
