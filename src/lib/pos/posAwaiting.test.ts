import { describe, expect, it } from "vitest";
import { isTerminalMethod } from "./posAwaiting";

describe("qué espera un tiquete de caja", () => {
  it("el Smart POS y el datáfono propio son EQUIPOS", () => {
    expect(isTerminalMethod("kushki_card_terminal")).toBe(true);
    expect(isTerminalMethod("external_terminal")).toBe(true);
  });

  it("lo demás se anuncia como «esperando el cobro», sin prometer datáfono", () => {
    for (const m of ["cash", "demo_cash", "kushki_bre_b", "kushki_pse", "voucher", "", null, undefined]) {
      expect(isTerminalMethod(m)).toBe(false);
    }
  });
});
