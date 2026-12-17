// Hallazgos de la revisión independiente (2026-12-17): cada uno con un caso
// que falla en 87abca05 y pasa con la corrección.
import { describe, expect, it } from "vitest";
import type { PurchaseInvoiceExtraction } from "@/lib/anthropic";
import {
  cleanIngredientName,
  findIngredientCandidates,
  MAX_CANDIDATES,
  parseItemName,
  similarNewEntries,
  type CatalogIngredient,
} from "./ingredientCandidates";
import { matchInvoice } from "./invoiceMatch";
import { MAX_AI_CANDIDATES } from "./invoiceCandidateAiShared";
import { resetInvoiceSupplier } from "./invoiceReviewAlias";
import * as decision from "./invoiceReviewDecision";
import type { InvoiceReviewLine } from "./invoiceReviewLine";
import * as merge from "@/app/operator/compras/oc/mergeCreatedIngredient";

const cat = (names: string[]): CatalogIngredient[] => names.map((name, i) => ({ id: `id-${i}`, name, measureKind: "count" }));
const top = (text: string, names: string[]) => findIngredientCandidates(text, cat(names));

describe("B1 — «no» y otras palabras que cambian el producto nunca se ignoran", () => {
  it.each([
    ["Leche pasteurizada", "LECHE NO PASTEURIZADA"],
    ["Envase retornable", "ENVASE NO RETORNABLE"],
    ["Cerveza alcoholica", "CERVEZA NO ALCOHOLICA"],
    ["Aceite refinado", "ACEITE NO REFINADO"],
    ["Leche descremada", "LECHE SEMIDESCREMADA"],
    ["Azucar", "AZUCAR LIGHT"],
    ["Gaseosa cola", "GASEOSA COLA ZERO"],
    ["Cerveza", "CERVEZA 0%"],
    ["Pan", "PAN LIBRE DE GLUTEN"],
    ["Leche con lactosa", "LECHE SIN LACTOSA"],
  ])("«%s» frente a «%s»: variante, nunca automático", (name, text) => {
    const r = top(text, [name]);
    expect(r.auto).toBeNull();
    expect(r.candidates[0]?.looksSame ?? false).toBe(false);
    if (r.candidates[0]) expect(r.candidates[0].conflicts.length).toBeGreaterThan(0);
  });
  it("la llave del automático es literal: solo ignora artículos y de/del/la/el/los/las/y/en/x/por", () => {
    expect(parseItemName("Leche no pasteurizada").identity).not.toBe(parseItemName("Leche pasteurizada").identity);
    expect(parseItemName("Agua con gas").identity).not.toBe(parseItemName("Agua gas").identity);
    expect(parseItemName("Crema de leche").identity).toBe(parseItemName("CREMA LECHE").identity);
    expect(parseItemName("Mora x kg").identity).toBe(parseItemName("MORA X KG").identity);
  });
});

describe("B2 — la barrera también compara lo que se crea en la MISMA petición", () => {
  it("«Limon taiti» o «LIMON TAHITI» (otra medida) junto a «Limon tahiti»", () => {
    expect(similarNewEntries([
      { name: "Limon tahiti", measureKind: "mass" },
      { name: "Limon taiti", measureKind: "mass" },
      { name: "LIMON TAHITI", measureKind: "count" },
      { name: "Toalla de cocina", measureKind: "count" },
      { name: "Limon tahiti", measureKind: "mass" },
    ])).toEqual([{ index: 1, otherIndex: 0, sameName: false, exactName: false }, { index: 2, otherIndex: 0, sameName: true, exactName: false }]);
    // Confirmadas como distintas por una persona: ya no son un par.
    expect(similarNewEntries([
      { name: "Limon tahiti", measureKind: "mass" }, { name: "Limon taiti", measureKind: "mass", distinctFrom: [0] },
    ])).toEqual([]);
  });
  it("la pantalla avisa antes: dos líneas nuevas parecidas entre sí", () => {
    const base = { qtyMode: "direct", presentations: "1", qty: "1", unit: "un", cost: "1", amountKind: "line", taxBasis: "net",
      taxPct: 0, taxAmount: "", incAmount: "", lowConfidence: false, readUnit: null, readQty: 1, suggestedPresentation: null } as const;
    const lines = [
      { ...base, key: 1, ingredientId: null, ingredientName: "Limon tahiti", measureKind: "mass" },
      { ...base, key: 2, ingredientId: null, ingredientName: "Limon taiti", measureKind: "mass" },
      { ...base, key: 3, ingredientId: null, ingredientName: "Toalla de cocina", measureKind: "count" },
    ] as InvoiceReviewLine[];
    expect(decision.similarNewLines(lines).map((p) => [p.a, p.b])).toEqual([[1, 2]]);
  });
});

describe("I1 — lo que evalúa la IA se puede mostrar", () => {
  it("la línea lleva los mismos 8 candidatos que recibe la IA", () => {
    // Caso de la revisión: 8 parecidos reales (con un catálogo grande, «malbec» no es común).
    const ingredients = [
      ...Array.from({ length: 8 }, (_, i) => ({
        id: `ing-${i + 1}`, name: `Malbec Reserva Especial ${(i + 1) * 100} ml`, measureKind: "count" as const,
      })),
      ...Array.from({ length: 1500 }, (_, i) => ({ id: `bg-${i}`, name: `Producto Fondo${i}`, measureKind: "count" as const })),
    ];
    const extraction = {
      documentType: "factura", supplierNit: null, supplierName: null, supplierInvoiceNumber: null, issueDate: null, currency: "COP",
      lines: [{ description: "MALBEC RESERVA ESPECIAL", quantity: 1, unit: null, unitPriceCents: 1, lineTotalCents: 1, taxPct: null, confidence: 1 }],
      invoiceSubtotalCents: null, invoiceTaxCents: null, invoiceTotalCents: null, invoiceIncCents: null,
      retefuenteCents: null, reteIvaCents: null, reteIcaCents: null, confidence: 1,
    } as PurchaseInvoiceExtraction;
    const line = matchInvoice(extraction, { suppliers: [], ingredients, priceList: [] }).lines[0];
    expect(line.candidates).toHaveLength(8);
    expect(MAX_AI_CANDIDATES).toBe(MAX_CANDIDATES);
    // La recomendación sobre el 8.º se ve y sube al primer lugar.
    const review = { key: 1, sourceLineIndex: 0, sourceDescription: "MALBEC RESERVA ESPECIAL", ingredientId: null,
      ingredientName: "Malbec", measureKind: "count", candidates: line.candidates, pendingDecision: true } as InvoiceReviewLine;
    const last = line.candidates![7].id;
    const next = decision.applyAiDecision(review, { sourceLineIndex: 0, verdict: "same", ingredientId: last, confidence: "high", reason: "x" });
    expect(next.aiSuggestion?.ingredientId).toBe(last);
    expect(next.candidates?.[0].id).toBe(last);
  });
});

describe("I2 — el automático no interpreta unidades, fracciones ni abreviaturas", () => {
  it.each([
    ["Huevo 30 años", "HUEVO 30 A"],
    ["Queso 1/10 kg", "QUESO 1 10 kg"],
    ["Aceite 1 L", "ACEITE 1000 ML"],
    ["Vino botella", "VINO BOT"],
    ["Ron 12 años", "RON 12A"],
    ["Leche 1 l", "LECHE 1 LT"],
  ])("«%s» frente a «%s»: nunca automático", (name, text) => {
    expect(top(text, [name]).auto).toBeNull();
  });
  it("pegado/separado y mayúsculas sí son el mismo literal", () => {
    expect(top("VINO 750ML", ["Vino 750 ML"]).auto?.name).toBe("Vino 750 ML");
    expect(top("CONTENEDOR J-1", ["Contenedor J1"]).auto?.name).toBe("Contenedor J1");
  });
});

describe("I3 — la misma palabra por sonido no funde palabras reales distintas", () => {
  it.each([
    ["Taza de cafe", "Tasa de cafe"], ["Vaso grande", "Bazo grande"], ["Taro polvo", "Tarro polvo"],
    ["Pera fresca", "Perra fresca"], ["Pan de perro", "Pan de pero"], ["Poro fresco", "Porro fresco"],
    ["Barra chocolate", "Vara chocolate"], ["Mermelada de baya", "Mermelada de valla"], ["Leche de vaca", "Leche de baca"],
  ])("«%s» frente a «%s»: nunca «parece el mismo»", (name, text) => {
    const c = top(text, [name]).candidates[0];
    expect(c?.looksSame ?? false).toBe(false);
  });
  it("sí funde una errata que no es palabra («taiti», «mozarella»)", () => {
    expect(top("LIMON TAITI", ["LIMON TAHITI"]).candidates[0]).toMatchObject({ looksSame: true });
    expect(top("QUESO MOZARELLA", ["Queso mozzarella"]).candidates[0]).toMatchObject({ looksSame: true });
  });
});

describe("I4 — «Usar este» en el alta rápida de OC no duplica ni borra el precio", () => {
  it("reutiliza el insumo de la lista local", () => {
    const list = [{ id: "a", name: "Harina", measureKind: "mass" as const, referencePriceCents: 4200 }];
    const result = merge.mergeCreatedIngredient(list, { id: "a", name: "Harina", measureKind: "mass" });
    expect(result.list).toHaveLength(1);
    expect(result.item.referencePriceCents).toBe(4200);
    expect(merge.mergeCreatedIngredient(list, { id: "b", name: "Sal", measureKind: "mass" }).list).toHaveLength(2);
  });
});

describe("M1 — plural simple de palabras en -e (desde N2: «parece el mismo», nunca automático)", () => {
  it.each([["carnes", "carne"], ["verdes", "verde"], ["chiles", "chile"], ["bases", "base"], ["moldes", "molde"],
    ["dulces", "dulce"], ["limones", "limon"], ["nueces", "nuez"], ["panes", "pan"]])("%s ~ %s", (plural, singular) => {
    const c = top(plural.toUpperCase(), [singular]).candidates[0];
    expect(c).toMatchObject({ looksSame: true, sameCore: false });
    expect(top(plural.toUpperCase(), [singular]).auto).toBeNull();
  });
});

describe("M2 — el nombre limpio conserva siglas y no inventa tildes", () => {
  it.each([
    ["HUEVOS AA X 30", "Huevos AA"], ["SALSA BBQ 500ML", "Salsa BBQ 500 ml"], ["LECHE UHT 1L", "Leche UHT 1 l"],
    ["LIMON TAITI", "Limon Taiti"], ["CREMA DE LECHE ALPINA 1L", "Crema de Leche Alpina 1 l"], ["SAL REFISAL", "Sal Refisal"],
    ["Angelica Zapata Malbec 750 ML", "Angelica Zapata Malbec 750 ml"],
  ])("%s → %s", (text, clean) => {
    expect(cleanIngredientName(text)).toBe(clean);
  });
});

describe("M3 — una fila del bloque con un parecido sin resolver no sale con «Crear estos N»", () => {
  it("solo se confirman las filas listas", () => {
    const base = { qtyMode: "direct", presentations: "1", qty: "1", unit: "un", cost: "1", amountKind: "line", taxBasis: "net",
      taxPct: 0, taxAmount: "", incAmount: "", lowConfidence: false, readUnit: null, readQty: 1, suggestedPresentation: null } as const;
    const lines = [
      { ...base, key: 1, ingredientId: null, ingredientName: "Queso mozarela", measureKind: "mass" },
      { ...base, key: 2, ingredientId: null, ingredientName: "Toalla de cocina", measureKind: "count" },
    ] as InvoiceReviewLine[];
    expect(decision.newBlockReady(lines, cat(["Queso mozzarella"])).map((l) => l.key)).toEqual([2]);
  });
});

describe("M4 — quitar el proveedor no manda al bloque una línea con parecidos reales", () => {
  it("vuelve a «por decidir»", () => {
    const candidate = { ...top("QSO MOZZ", ["Queso mozzarella"]).candidates[0] };
    const line = {
      key: 1, sourceLineIndex: 0, sourceDescription: "QSO MOZZ", matchSource: "alias", ingredientId: "id-0",
      ingredientName: "Queso mozzarella", measureKind: "count", suggestedPresentation: null, qtyMode: "direct", presentations: "1",
      qty: "1", unit: "un", cost: "1", amountKind: "line", taxBasis: "net", taxPct: 0, taxAmount: "", incAmount: "",
      lowConfidence: false, readUnit: null, readQty: 1, candidates: [candidate], pendingDecision: false,
    } as InvoiceReviewLine;
    expect(resetInvoiceSupplier(line)).toMatchObject({ ingredientId: null, pendingDecision: true });
  });
});
