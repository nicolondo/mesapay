import { it, expect } from "vitest";
import { cardDisplaySchema, resolveCardDisplay } from "./cardDisplay";

const submitted = { last4: "0012", expMonth: 5, expYear: 2031 };
const empty = { brand: null, last4: null, expMonth: null, expYear: null };

it("uses tokenization display data when the provider only returns an id", () => {
  expect(resolveCardDisplay(empty, submitted)).toEqual({ brand: null, ...submitted });
  expect(resolveCardDisplay(empty)).toEqual(empty);
});
it("prefers provider metadata and never mixes different cards", () => {
  const provider = { ...empty, brand: "Visa", expMonth: 10 };
  expect(resolveCardDisplay(provider, submitted)).toEqual({ ...submitted, brand: "Visa", expMonth: 10 });
  expect(resolveCardDisplay({ ...provider, last4: "4321" }, submitted)).toEqual({ ...provider, last4: "4321" });
});
it("only accepts display fields and discards malformed provider metadata", () => {
  for (const invalid of [{ last4: "0".repeat(16) }, { cvv: "123" }, { expMonth: 13 }, { expYear: 12345 }]) {
    expect(cardDisplaySchema.safeParse({ ...submitted, ...invalid }).success).toBe(false);
  }
  expect(resolveCardDisplay({ brand: "0".repeat(16), last4: "0".repeat(16), expMonth: 123, expYear: 345 }))
    .toEqual(empty);
});

it.each([[31, 2031], [2031, 2031], [0, null], [2000, null], [345, null], [-1, null], [30.5, null]])(
  "normalizes provider expiry year %s to %s", (expYear, expected) => {
    expect(resolveCardDisplay({ ...empty, expYear }).expYear).toBe(expected);
  },
);
