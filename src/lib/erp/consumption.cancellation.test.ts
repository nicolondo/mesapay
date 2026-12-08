import { expect, it } from "vitest";
import { explodeOrderConsumption } from "./consumption";

const recipes = new Map([["soup", {
  items: [{ ingredientId: "rice", qtyBase: 20, wastePct: 0 }],
  modifierItems: [],
}]]);

it.each([
  // roundCancelled, cancellationKind, consumption for a live line / a cancelled line
  [false, "comp",   20, 20],
  [false, "cancel", 20,  0],
  [false, null,     20,  0],
  [true,  "comp",   20, 20],
  [true,  "cancel",  0,  0],
  [true,  null,      0,  0],
] as const)("roundCancelled=%s, kind=%s consumes %i live and %i cancelled", (roundCancelled, cancellationKind, live, cancelled) => {
  const line = { menuItemId: "soup", qty: 1, roundCancelled, cancellationKind };
  for (const [cancelledAt, expected] of [[null, live], [new Date(0), cancelled]] as const) {
    const totals = explodeOrderConsumption([{ ...line, cancelledAt }], recipes);
    expect(totals).toEqual(expected ? new Map([["rice", expected]]) : new Map());
  }
});
