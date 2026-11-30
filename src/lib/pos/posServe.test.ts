// Una ronda de caja sin cobrar no se entrega — y el filtro se compone
// con AND, no con spread.
import type { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { servableRoundsWhere, UNPAID_POS_ROUND } from "./posServe";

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
