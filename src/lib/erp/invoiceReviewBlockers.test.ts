import { describe, expect, it } from "vitest";
import type { InvoiceReviewLine } from "./invoiceReviewLine";
import { reviewBlockers } from "./invoiceReviewBlockers";

function line(key: number, overrides: Partial<InvoiceReviewLine> = {}): InvoiceReviewLine {
  return {
    key, sourceLineIndex: key, sourceDescription: `LINEA ${key}`, ingredientId: `ing-${key}`, ingredientName: `Insumo ${key}`,
    measureKind: "count", suggestedPresentation: null, qtyMode: "direct", presentations: "1", qty: "2", unit: "un",
    cost: "1000", amountKind: "line", taxBasis: "net", taxPct: 19, taxAmount: "", incAmount: "",
    lowConfidence: false, readUnit: "un", readQty: 2, ...overrides,
  };
}
const base = { hasSupplier: true, catalog: null, unallocatedConsumption: false, needsAck: false, acked: false };

describe("lo que impide confirmar la revisión de una factura (una sola fuente)", () => {
  it("sin nada pendiente, la lista está vacía", () => {
    expect(reviewBlockers({ ...base, lines: [line(1)], amountsReady: [true] })).toEqual([]);
  });

  it("sigue el orden de Confirmar: proveedor, consumo, casilla, decisiones, pares, bloque y por línea", () => {
    const lines = [
      line(1, { ingredientId: null, ingredientName: "Pimienta Guayabita", pendingDecision: false }),
      line(2, { ingredientId: null, ingredientName: "Pimienta Guayavita", pendingDecision: false }),
      line(3, { ingredientId: null, pendingDecision: true, candidates: [] }),
      line(4, { qty: "" }),
    ];
    const kinds = reviewBlockers({
      ...base, hasSupplier: false, unallocatedConsumption: true, needsAck: true, lines, amountsReady: [true, true, true, false],
    }).map((b) => b.kind);
    expect(kinds).toEqual(["supplier", "unallocatedConsumption", "ack", "undecided", "pair", "newBlock", "qty", "amounts"]);
  });

  it("un nombre vacío en CUALQUIER línea sin insumo es un pendiente, también fuera del bloque", () => {
    const confirmed = line(1, { ingredientId: null, ingredientName: " ", confirmedNew: true });
    expect(reviewBlockers({ ...base, lines: [confirmed], amountsReady: [true] })).toEqual([{ kind: "noName", key: 1 }]);
  });

  it("un par entre dos líneas ya confirmadas también cuenta (sin tocar sus decisiones)", () => {
    const lines = [
      line(1, { ingredientId: null, ingredientName: "Pimienta Guayabita", confirmedNew: true }),
      line(2, { ingredientId: null, ingredientName: "Pimienta Guayavita", confirmedNew: true }),
    ];
    expect(reviewBlockers({ ...base, lines, amountsReady: [true, true] })).toEqual([{ kind: "pair", a: 1, b: 2 }]);
    expect(lines.map((l) => l.confirmedNew)).toEqual([true, true]);
  });

  it("la casilla ya marcada no bloquea; sin líneas, bloquea", () => {
    expect(reviewBlockers({ ...base, needsAck: true, acked: true, lines: [line(1)], amountsReady: [true] })).toEqual([]);
    expect(reviewBlockers({ ...base, lines: [], amountsReady: [] })).toEqual([{ kind: "noLines" }]);
  });
});
