import { describe, expect, it } from "vitest";
import { chooseDinerBenefit } from "./dinerDiscount";
import { customerIdentityHash, recipientHash } from "./verifiedDinerCustomer";

const identity = { restaurantId: "r", id: "c", docType: "CC", docNumber: "12.345", email: "A@example.test" } as const;

describe("identidad comprobada", () => {
  it("normaliza el buzón y documento sin confundir personas o comercios", () => {
    expect(recipientHash(identity.email)).toBe(recipientHash(" a@EXAMPLE.test "));
    const hash = customerIdentityHash(identity);
    expect(customerIdentityHash({ ...identity, email: "a@example.test", docNumber: "12345" })).toBe(hash);
    for (const change of [{ restaurantId: "other" }, { id: "other" }, { email: "b@example.test" },
      { docNumber: "12346" }, { docType: "CE" as const }]) {
      expect(customerIdentityHash({ ...identity, ...change })).not.toBe(hash);
    }
  });

  it.each([
    [null, true, 1250, true], [12, true, 1250, true], [13, true, 1250, false],
    [10, true, 1000, false], [5, false, 2000, false], [null, true, 0, false],
  ] as const)("elige uno entre %s y %s / %i bps", (own, discountEnabled, discountBps, wins) => {
    const customer = { id: "customer", discountEnabled, discountBps };
    expect(chooseDinerBenefit(own, customer)).toEqual(wins
      ? { discountPct: null, customer }
      : { discountPct: own, customer: null });
  });
});
