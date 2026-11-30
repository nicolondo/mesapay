// El prepago de la caja: la misma regla para las tres rutas que mueven
// una ronda (cocina, ronda entera, servir toda la orden).
import { describe, expect, it, vi } from "vitest";
import {
  isPosTableKind,
  isUnpaidRoundStatus,
  POS_ROUND_UNPAID,
  posOrderUnpaidInTx,
  posRoundUnpaidInTx,
} from "./posPrepaid";

const tx = (round: { status: string } | null, openRounds = 0) =>
  ({
    round: { findUnique: vi.fn(async () => round) },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  }) as any;

describe("la regla, sin consultar nada", () => {
  it("sólo una fila `pos` es un tiquete de caja", () => {
    expect(isPosTableKind("pos")).toBe(true);
    for (const k of ["standard", "pickup", "manual", null, undefined]) {
      expect(isPosTableKind(k)).toBe(false);
    }
  });

  it("sin cobrar = la ronda en `open`", () => {
    expect(isUnpaidRoundStatus("open")).toBe(true);
    for (const s of ["placed", "in_kitchen", "ready", "served", "cancelled", null]) {
      expect(isUnpaidRoundStatus(s)).toBe(false);
    }
  });

  it("el código que viaja es estable", () => {
    expect(POS_ROUND_UNPAID).toBe("pos_round_unpaid");
  });
});

describe("una ronda", () => {
  it("de caja y `open`: bloqueada", async () => {
    expect(await posRoundUnpaidInTx(tx({ status: "open" }), { tableKind: "pos", roundId: "r1" }))
      .toBe(true);
  });

  it("de caja ya soltada por el pago: pasa", async () => {
    expect(await posRoundUnpaidInTx(tx({ status: "placed" }), { tableKind: "pos", roundId: "r1" }))
      .toBe(false);
  });

  // El punto del orden de las comprobaciones: en una mesa del salón esto
  // no puede costar ni una consulta más que antes.
  it.each(["standard", "pickup", "manual"])("en una mesa %s no consulta nada", async (kind) => {
    const t = tx({ status: "open" });
    expect(await posRoundUnpaidInTx(t, { tableKind: kind, roundId: "r1" })).toBe(false);
    expect(t.round.findUnique).not.toHaveBeenCalled();
  });

  it("una línea libre sin ronda no se bloquea", async () => {
    const t = tx(null);
    expect(await posRoundUnpaidInTx(t, { tableKind: "pos", roundId: null })).toBe(false);
    expect(t.round.findUnique).not.toHaveBeenCalled();
  });
});

describe("la cuenta entera («servir toda la orden»)", () => {
  const txCount = (count: number) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ({ round: { count: vi.fn(async () => count) } }) as any;

  it("con alguna ronda sin cobrar, bloqueada", async () => {
    expect(await posOrderUnpaidInTx(txCount(1), { tableKind: "pos", orderId: "o1" })).toBe(true);
  });

  it("con todas cobradas, pasa", async () => {
    expect(await posOrderUnpaidInTx(txCount(0), { tableKind: "pos", orderId: "o1" })).toBe(false);
  });

  it("en una mesa del salón no consulta nada", async () => {
    const t = txCount(5);
    expect(await posOrderUnpaidInTx(t, { tableKind: "standard", orderId: "o1" })).toBe(false);
    expect(t.round.count).not.toHaveBeenCalled();
  });
});
