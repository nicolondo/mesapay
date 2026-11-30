// Una ronda de caja sin cobrar no se entrega — y el filtro se compone
// con AND, no con spread.
import type { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { isUnpaidPosItem, servableRoundsWhere, UNPAID_POS_ROUND } from "./posServe";

describe("la consulta del Salón", () => {
  it("añade la exclusión SIN pisar lo que ya filtraba", () => {
    const original = {
      order: { restaurantId: "r1", status: { not: "cancelled" } },
      items: { some: { kitchenStatus: "ready" } },
    } satisfies Prisma.RoundWhereInput;
    const composed = servableRoundsWhere(original);
    expect(composed).toEqual({
      AND: [original, { NOT: UNPAID_POS_ROUND }],
    });
    // Lo de quien llama queda intacto: ni `status` ni `order` se pisan.
    expect((composed.AND as Prisma.RoundWhereInput[])[0]).toBe(original);
  });

  it("un filtro propio sobre `status` convive con el de caja", () => {
    const composed = servableRoundsWhere({ status: "ready" });
    expect(composed.AND).toEqual([{ status: "ready" }, { NOT: UNPAID_POS_ROUND }]);
  });
});

describe("la acción de entregar", () => {
  const posOrder = { table: { kind: "pos" } };
  const mesa = { table: { kind: "standard" } };

  it("un plato de caja con la ronda abierta NO se entrega", () => {
    expect(isUnpaidPosItem({ round: { status: "open" }, order: posOrder })).toBe(true);
  });

  it("cobrado (la ronda ya se soltó), sí", () => {
    for (const status of ["placed", "in_kitchen", "ready", "served"]) {
      expect(isUnpaidPosItem({ round: { status }, order: posOrder })).toBe(false);
    }
  });

  it("una mesa del salón no la toca nunca, ni con la ronda abierta", () => {
    expect(isUnpaidPosItem({ round: { status: "open" }, order: mesa })).toBe(false);
  });

  it("una ronda prepaga de MOSTRADOR tampoco: eso es como estaba", () => {
    // En un comercio `counter` la ronda también nace `open`, pero su mesa
    // no es `pos`. Paridad con origin/main.
    expect(isUnpaidPosItem({ round: { status: "open" }, order: { table: { kind: "pickup" } } }))
      .toBe(false);
  });

  it("una línea suelta sin ronda no se bloquea", () => {
    expect(isUnpaidPosItem({ round: null, order: posOrder })).toBe(false);
  });
});
