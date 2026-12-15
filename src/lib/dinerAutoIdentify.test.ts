import { describe, expect, it } from "vitest";
import { shouldRunAutoIdentify } from "./dinerAutoIdentify";

describe("shouldRunAutoIdentify", () => {
  it("solo cuando el pedido coincide con el marcador", () => {
    const marker = {
      returnTo: "/t/x/menu",
      autoIdentifyOrderId: "o1",
      createdAt: Date.now(),
    };
    expect(shouldRunAutoIdentify(marker, "o1")).toBe(true);
    expect(shouldRunAutoIdentify(marker, "o2")).toBe(false);
    expect(shouldRunAutoIdentify(null, "o1")).toBe(false);
  });
});