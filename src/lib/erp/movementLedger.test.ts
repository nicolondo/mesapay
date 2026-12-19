import { describe, expect, it } from "vitest";
import { movementDocument, parseMovementQuery, type MovementSources } from "./movementLedger";

const parse = (query: string) => parseMovementQuery(new URLSearchParams(query));
const none: MovementSources = { purchaseOrder: null, supplierCreditNote: null, order: null, stockCount: null, productionBatch: null };
const ID = "cmxqj3s0000041r3py65ssdi9";

describe("parámetros del historial de movimientos", () => {
  it("acepta insumo, cursor, tipo y kardex", () => {
    expect(parse(`ingredientId=${ID}&cursor=${ID}&kind=waste&ledger=1`)).toMatchObject({
      success: true, data: { ingredientId: ID, cursor: ID, kind: "waste", ledger: "1" },
    });
    expect(parse("")).toMatchObject({ success: true, data: {} });
    // Un id viejo con forma de UUID (guiones) también vale.
    expect(parse("ingredientId=123e4567-e89b-12d3-a456-426614174000&ledger=1").success).toBe(true);
    // Vacío = ausente (el filtro «Todos» manda kind vacío).
    expect(parse(`ingredientId=${ID}&kind=`)).toMatchObject({ success: true, data: { ingredientId: ID } });
  });

  it("rechaza tipos desconocidos, ids raros y kardex sin insumo", () => {
    for (const query of ["kind=robo", "kind=WASTE", "ingredientId=a b", `ingredientId=${"x".repeat(41)}`, "cursor=../x", "ledger=1", `ledger=true&ingredientId=${ID}`]) {
      expect(parse(query).success, query).toBe(false);
    }
  });
});

describe("documento de origen", () => {
  it("enlaza la orden de compra y la nota crédito solo con Compras activo", () => {
    const po = { ...none, purchaseOrder: { id: "po1", number: 12 } };
    expect(movementDocument(po, ["inventory", "purchasing"])).toEqual({ type: "purchase_order", ref: "12", date: null, href: "/operator/compras?oc=po1" });
    expect(movementDocument(po, ["inventory"])).toMatchObject({ type: "purchase_order", ref: "12", href: null });
    const note = { ...none, supplierCreditNote: { id: "n 1", number: "NC-3" } };
    expect(movementDocument(note, ["purchasing"])).toMatchObject({ ref: "NC-3", href: "/operator/compras/notas-credito?nota=n%201" });
  });

  it("la cuenta, el conteo y el lote", () => {
    expect(movementDocument({ ...none, order: { id: "o1", shortCode: "AB12" } }, [])).toEqual({ type: "order", ref: "AB12", date: null, href: "/operator/orders/o1" });
    const at = new Date("2026-12-01T15:00:00Z");
    expect(movementDocument({ ...none, stockCount: { id: "c1", createdAt: at } }, ["inventory"])).toEqual({ type: "count", ref: null, date: at.toISOString(), href: "/operator/inventario?tab=conteos" });
    expect(movementDocument({ ...none, productionBatch: { id: "b1", createdAt: at } }, ["production"])).toEqual({ type: "production", ref: null, date: at.toISOString(), href: null });
    expect(movementDocument(none, ["inventory"])).toBeNull();
  });
});
