import { describe, expect, it } from "vitest";
import {
  POS_TABLE_FIRST_NUMBER,
  canDiscardPosTicket,
  nextPosTableNumber,
} from "./posTicket";

describe("nextPosTableNumber — dónde se numeran las filas de caja", () => {
  it("la primera arranca en -1000, lejos de recogida y facturas manuales", () => {
    expect(nextPosTableNumber([])).toBe(POS_TABLE_FIRST_NUMBER);
    expect(nextPosTableNumber([1, 2, 3])).toBe(-1000);
    expect(nextPosTableNumber([0])).toBe(-1000);
  });

  it("con la de recogida y facturas manuales ya creadas sigue en -1000", () => {
    expect(nextPosTableNumber([1, 2, -1, -100, -101])).toBe(-1000);
  });

  it("después baja de a uno", () => {
    expect(nextPosTableNumber([1, -1, -100, -1000])).toBe(-1001);
    expect(nextPosTableNumber([-1000, -1001, -1002])).toBe(-1003);
  });

  it("nunca pisa a la de recogida ni a una manual", () => {
    for (const existing of [[], [-1], [-100], [-1, -100, -150]]) {
      const next = nextPosTableNumber(existing);
      expect(next).toBeLessThanOrEqual(POS_TABLE_FIRST_NUMBER);
      expect(existing).not.toContain(next);
    }
  });
});

describe("canDiscardPosTicket — sólo se tira lo que está vacío", () => {
  const empty = { status: "open", items: [], payments: [] };

  it("un tiquete recién abierto se puede descartar", () => {
    expect(canDiscardPosTicket(empty)).toBe(true);
  });

  it("con todos los platos ya cancelados, también", () => {
    expect(
      canDiscardPosTicket({ ...empty, items: [{ cancelledAt: new Date() }] }),
    ).toBe(true);
  });

  it("con comida pedida NO: eso se cancela por el camino de siempre", () => {
    expect(
      canDiscardPosTicket({ ...empty, items: [{ cancelledAt: null }] }),
    ).toBe(false);
    expect(
      canDiscardPosTicket({
        ...empty,
        items: [{ cancelledAt: new Date() }, { cancelledAt: null }],
      }),
    ).toBe(false);
  });

  it("con cualquier cobro encima, tampoco", () => {
    expect(canDiscardPosTicket({ ...empty, payments: [{}] })).toBe(false);
  });

  it.each(["paid", "cancelled"])("un tiquete %s ya no se descarta", (status) => {
    expect(canDiscardPosTicket({ ...empty, status })).toBe(false);
  });
});
