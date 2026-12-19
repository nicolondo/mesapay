// Queja del dueño (2026-12-16): «cuando se ingresan facturas de compra con
// IA se están duplicando algunos insumos que ya están creados con otro
// nombre parecido». Esta prueba falla en origin/main (8fb5cd9a): la línea
// salía como «crear insumo» aunque el insumo ya existía, o se emparejaba
// sola con un insumo distinto.
import { describe, expect, it } from "vitest";
import type { PurchaseInvoiceExtraction } from "@/lib/anthropic";
import { matchInvoice, type IngredientRef } from "./invoiceMatch";

function invoice(description: string): PurchaseInvoiceExtraction {
  return {
    documentType: "factura", supplierNit: null, supplierName: "Licores del Valle", supplierInvoiceNumber: "FV-1",
    issueDate: "2026-12-10", currency: "COP",
    lines: [{ description, quantity: 6, unit: "und", unitPriceCents: 6_500_000, lineTotalCents: 39_000_000, taxPct: "19", confidence: 0.95 }],
    invoiceSubtotalCents: null, invoiceTaxCents: null, invoiceTotalCents: null, invoiceIncCents: null,
    retefuenteCents: null, reteIvaCents: null, reteIcaCents: null, confidence: 0.95,
  };
}

function lineFor(description: string, ingredients: IngredientRef[]) {
  return matchInvoice(invoice(description), { suppliers: [], ingredients, priceList: [] }).lines[0] as ReturnType<typeof matchInvoice>["lines"][number] & {
    decision?: string;
    candidates?: { id: string }[];
  };
}

const proposesExisting = (line: ReturnType<typeof lineFor>, id: string) =>
  (line.ingredient.kind === "matched" && line.ingredient.ingredient.id === id)
  || (line.decision === "decide" && (line.candidates ?? []).some((c) => c.id === id));

describe("factura con IA frente a insumos que ya existen con otro nombre", () => {
  it.each([
    ["Vino Angelica Zapata Malbec", "ANGELICA ZAPATA MALBEC 750 ML"],
    ["Angelica Zapata Malbec 750 ml", "ANGELICA ZAPATA MALBEC 750ML"],
    ["Queso mozzarella", "QSO MOZZ X 2.5KG"],
    ["Limón tahití", "LIMONES TAHITI"],
    ["Carne molida de res", "CARNE DE RES MOLIDA"],
  ])("«%s» ya existe: «%s» no se propone como insumo nuevo", (name, description) => {
    const line = lineFor(description, [{ id: "existing", name, measureKind: "count" }, { id: "other", name: "Servilleta de mesa", measureKind: "count" }]);
    expect(proposesExisting(line, "existing")).toBe(true);
  });

  it("nunca se empareja solo con un insumo distinto: «QUESO AZUL» no es la subreceta «Sub Salsa Queso Azul»", () => {
    const line = lineFor("QUESO AZUL", [{ id: "sub", name: "Sub Salsa Queso Azul", measureKind: "mass" }]);
    expect(line.ingredient.kind).not.toBe("matched");
    expect(line.decision).toBe("decide");
  });

  it("nunca se empareja solo con otro tamaño: 750 ml no es 375 ml", () => {
    const line = lineFor("ANGELICA ZAPATA MALBEC 750 ML", [
      { id: "generic", name: "Angelica Zapata Malbec", measureKind: "count" },
      { id: "small", name: "Angelica Zapata Malbec 375 ml", measureKind: "count" },
    ]);
    expect(line.ingredient.kind).not.toBe("matched");
    expect(line.decision).toBe("decide");
  });
});
