import { expect, it } from "vitest";
import { phoneVariants } from "./phones";

it.each([
  ["+525512345678", "+5215512345678"],
  ["+541112345678", "+5491112345678"],
  ["+551187654321", "+5511987654321"],
])("matches mobile variants of %s in both directions", (a, b) => {
  expect(phoneVariants(a)).toEqual([a, b]);
  expect(phoneVariants(b)).toEqual([b, a]);
});
it.each(["+551123456789", "+573001234567", "+5212"])("does not alter %s", number => {
  expect(phoneVariants(number)).toEqual([number]);
});
