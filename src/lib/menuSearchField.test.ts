import { describe, expect, it, vi } from "vitest";
import { selectAllSearchInput, shouldBlurSearchOnClear } from "./menuSearchField";

describe("menuSearchField", () => {
  it("shouldBlurSearchOnClear sigue al puntero coarse", () => {
    vi.stubGlobal("window", {
      matchMedia: () => ({ matches: true }),
    });
    expect(shouldBlurSearchOnClear()).toBe(true);
  });

  it("selectAllSearchInput llama setSelectionRange", () => {
    vi.stubGlobal("requestAnimationFrame", (fn: () => void) => {
      fn();
      return 0;
    });
    const el = {
      value: "abc",
      setSelectionRange: vi.fn(),
    } as unknown as HTMLInputElement;
    selectAllSearchInput(el);
    expect(el.setSelectionRange).toHaveBeenCalledWith(0, 3);
  });
});