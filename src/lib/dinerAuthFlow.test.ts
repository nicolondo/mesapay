import { describe, expect, it, beforeEach, vi } from "vitest";
import {
  markDinerAuthReturn,
  takeDinerAuthReturn,
  peekDinerAuthReturn,
  withSignedInQuery,
  consumeSignedInQuery,
} from "./dinerAuthFlow";

describe("dinerAuthFlow", () => {
  const slug = "casa";

  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    });
  });

  it("guarda y consume el marcador una sola vez", () => {
    markDinerAuthReturn(slug, "/t/casa/menu?table=x", "ord-1");
    expect(peekDinerAuthReturn(slug)?.autoIdentifyOrderId).toBe("ord-1");
    const taken = takeDinerAuthReturn(slug);
    expect(taken?.returnTo).toBe("/t/casa/menu?table=x");
    expect(takeDinerAuthReturn(slug)).toBeNull();
  });

  it("withSignedInQuery añade signedIn=1", () => {
    expect(withSignedInQuery("/t/casa/menu?table=1")).toContain("signedIn=1");
  });

  it("consumeSignedInQuery limpia el parámetro", () => {
    vi.stubGlobal("window", {
      location: { href: "https://x.test/t/casa/menu?signedIn=1&table=a" },
      history: { replaceState: vi.fn() },
    });
    expect(consumeSignedInQuery()).toBe(true);
    expect(window.history.replaceState).toHaveBeenCalledWith(
      null,
      "",
      "/t/casa/menu?table=a",
    );
  });
});