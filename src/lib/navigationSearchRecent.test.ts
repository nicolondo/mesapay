import { describe, expect, it } from "vitest";
import {
  NAV_SEARCH_RECENT_MAX,
  filterRecentHrefs,
  navigationSearchRecentStorageKey,
  parseRecentHrefs,
  pushRecentHref,
} from "./navigationSearchRecent";

describe("navigationSearchRecent", () => {
  it("arma la clave de storage por ámbito", () => {
    expect(navigationSearchRecentStorageKey("r1:u1")).toBe("mesapay.navigationSearchRecent.r1:u1");
    expect(navigationSearchRecentStorageKey("  ")).toBe("mesapay.navigationSearchRecent.anon");
  });

  it("parsea JSON válido y tolera corrupción", () => {
    expect(parseRecentHrefs('["/a","/b"]')).toEqual(["/a", "/b"]);
    expect(parseRecentHrefs("{no-array")).toEqual([]);
    expect(parseRecentHrefs('[1,"/ok"]')).toEqual(["/ok"]);
  });

  it("deduplica, filtra inexistentes y aplica tope", () => {
    const allowed = new Set(["/a", "/b", "/c", "/d", "/e", "/f"]);
    const raw = ["/gone", "/a", "/b", "/a", "/c", "/d", "/e", "/f", "/extra"];
    expect(filterRecentHrefs(raw, allowed)).toEqual(["/a", "/b", "/c", "/d", "/e"]);
    expect(filterRecentHrefs(raw, allowed).length).toBe(NAV_SEARCH_RECENT_MAX);
  });

  it("empuja al frente y recorta", () => {
    expect(pushRecentHref(["/a", "/b"], "/c")).toEqual(["/c", "/a", "/b"]);
    expect(pushRecentHref(["/a", "/b"], "/a")).toEqual(["/a", "/b"]);
    const long = Array.from({ length: 8 }, (_, i) => `/x${i}`);
    expect(pushRecentHref(long, "/new").length).toBe(NAV_SEARCH_RECENT_MAX);
    expect(pushRecentHref(long, "/new")[0]).toBe("/new");
  });
});