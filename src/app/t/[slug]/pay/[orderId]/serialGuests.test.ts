import { describe, expect, it } from "vitest";
import { serialGuestsKey } from "./serialGuests";

describe("serialGuestsKey", () => {
  it("distingue listas que se confundirían sin separador", () => {
    expect(serialGuestsKey(["An", "a"])).not.toBe(serialGuestsKey(["A", "na"]));
    expect(serialGuestsKey(["Ana"])).not.toBe(serialGuestsKey(["An", "a"]));
    expect(serialGuestsKey(["Ana"])).not.toBe(serialGuestsKey(["Ana", ""]));
    expect(serialGuestsKey([])).not.toBe(serialGuestsKey([""]));
  });

  it("cambia cada vez que se cobra a alguien más y es estable para la misma lista", () => {
    const pasos = [[], ["An"], ["An", "a"], ["An", "a", "Ana"]].map(serialGuestsKey);
    expect(new Set(pasos).size).toBe(pasos.length);
    expect(serialGuestsKey(["An", "a"])).toBe(serialGuestsKey(["An", "a"]));
  });
});
