import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  onSearchInputFocus,
  onSearchInputPointerDown,
  onSearchInputPointerUp,
  selectAllSearchInput,
  shouldBlurSearchOnClear,
} from "./menuSearchField";

/**
 * Campo de texto mínimo que se comporta como un <input> al teclear: cada
 * tecla dispara keydown/beforeinput, reemplaza la selección y deja el
 * cursor detrás. Sirve para comprobar el RESULTADO (el texto escrito), no
 * cuántas veces se llamó a algo.
 */
function fakeInput(initial: string) {
  const listeners = new Map<string, Set<(e: Event) => void>>();
  const doc = { activeElement: null as unknown };
  const el = {
    value: initial,
    selectionStart: initial.length,
    selectionEnd: initial.length,
    ownerDocument: doc,
    setSelectionRange(start: number, end: number) {
      this.selectionStart = Math.min(start, this.value.length);
      this.selectionEnd = Math.min(end, this.value.length);
    },
    addEventListener(type: string, fn: (e: Event) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: (e: Event) => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type: string, init: { key?: string } = {}) {
      const event = { type, ctrlKey: false, metaKey: false, altKey: false, ...init } as unknown as Event;
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
    },
    focus() {
      doc.activeElement = el;
      // Como Safari: tras el foco, el cursor queda al final.
      el.selectionStart = el.selectionEnd = el.value.length;
    },
    blur() {
      doc.activeElement = null;
    },
    type(ch: string) {
      // Como el navegador: keydown y beforeinput ANTES de insertar.
      el.dispatch("keydown", { key: ch });
      el.dispatch("beforeinput");
      const { selectionStart: s, selectionEnd: e } = el;
      el.value = el.value.slice(0, s) + ch + el.value.slice(e);
      el.selectionStart = el.selectionEnd = s + ch.length;
      el.dispatch("input");
    },
    listenerCount: () => [...listeners.values()].reduce((n, set) => n + set.size, 0),
  };
  return el;
}

describe("selectAllSearchInput", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", (fn: () => void) => setTimeout(fn, 16) as unknown as number);
    vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("al volver a tocar, selecciona todo aunque el motor mueva el cursor al final", () => {
    const el = fakeInput("pollo");
    el.focus();
    selectAllSearchInput(el as unknown as HTMLInputElement);
    el.selectionStart = el.selectionEnd = 5; // el toque recoloca el cursor
    vi.advanceTimersByTime(100);
    expect([el.selectionStart, el.selectionEnd]).toEqual([0, 5]);
  });

  it("teclear justo después de tocar reemplaza el texto en orden («xyz», no «yzx»)", () => {
    const el = fakeInput("abc");
    el.focus();
    selectAllSearchInput(el as unknown as HTMLInputElement);
    // Como WebKit: el toque deja el cursor al final y la primera tecla llega
    // antes de que corran las repeticiones diferidas.
    el.selectionStart = el.selectionEnd = 3;
    el.type("x");
    vi.advanceTimersByTime(17); // corre el frame
    el.type("y");
    vi.advanceTimersByTime(10);
    el.type("z");
    vi.advanceTimersByTime(100);
    expect(el.value).toBe("xyz");
    expect([el.selectionStart, el.selectionEnd]).toEqual([3, 3]);
    expect(el.listenerCount()).toBe(0);
  });

  it("una flecha justo después de tocar mueve el cursor sin volver a seleccionar", () => {
    const el = fakeInput("abc");
    el.focus();
    selectAllSearchInput(el as unknown as HTMLInputElement);
    el.dispatch("keydown", { key: "ArrowLeft" });
    el.selectionStart = el.selectionEnd = 2;
    vi.advanceTimersByTime(100);
    expect([el.selectionStart, el.selectionEnd]).toEqual([2, 2]);
    expect(el.listenerCount()).toBe(0);
  });

  it("si el valor cambia por otra vía, no vuelve a seleccionar", () => {
    const el = fakeInput("abc");
    el.focus();
    selectAllSearchInput(el as unknown as HTMLInputElement);
    el.value = "abcd";
    el.selectionStart = el.selectionEnd = 4;
    vi.advanceTimersByTime(100);
    expect([el.selectionStart, el.selectionEnd]).toEqual([4, 4]);
  });

  it("si el campo pierde el foco, no selecciona ni deja escuchas", () => {
    const el = fakeInput("abc");
    el.focus();
    selectAllSearchInput(el as unknown as HTMLInputElement);
    el.blur();
    el.selectionStart = el.selectionEnd = 1;
    vi.advanceTimersByTime(100);
    expect([el.selectionStart, el.selectionEnd]).toEqual([1, 1]);
    expect(el.listenerCount()).toBe(0);
  });

  it("campo vacío: nada que seleccionar", () => {
    const el = fakeInput("");
    el.focus();
    selectAllSearchInput(el as unknown as HTMLInputElement);
    vi.advanceTimersByTime(100);
    expect(el.listenerCount()).toBe(0);
  });
});

// N2: seleccionar todo sólo al VOLVER a tocar el campo (no tenía el foco);
// dentro del campo ya enfocado el toque coloca el cursor y el arrastre
// selecciona una parte. El orden de eventos es el de un toque real.
describe("toques en el buscador", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", (fn: () => void) => setTimeout(fn, 16) as unknown as number);
    vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** Toque táctil: pointerdown → pointerup → foco (si no lo tenía) → el motor coloca el cursor. */
  function tap(el: ReturnType<typeof fakeInput>, caret: [number, number]) {
    const input = el as unknown as HTMLInputElement;
    onSearchInputPointerDown(input);
    onSearchInputPointerUp(input);
    if (el.ownerDocument.activeElement !== el) {
      el.focus();
      onSearchInputFocus(input);
    }
    el.selectionStart = caret[0];
    el.selectionEnd = caret[1];
    vi.advanceTimersByTime(100);
    return [el.selectionStart, el.selectionEnd];
  }

  it("primer toque (sin foco) selecciona todo; el segundo, ya dentro, coloca el cursor", () => {
    const el = fakeInput("pollo asado");
    expect(tap(el, [11, 11])).toEqual([0, 11]);
    expect(tap(el, [3, 3])).toEqual([3, 3]);
    // Salir y volver a tocar: otra vez todo.
    el.blur();
    expect(tap(el, [11, 11])).toEqual([0, 11]);
  });

  it("un segundo toque a los pocos ms cancela la reselección pendiente del primero", () => {
    const el = fakeInput("pollo asado");
    const input = el as unknown as HTMLInputElement;
    onSearchInputPointerDown(input);
    onSearchInputPointerUp(input);
    el.focus();
    onSearchInputFocus(input);
    vi.advanceTimersByTime(5); // aún no corrió el frame
    onSearchInputPointerDown(input);
    el.selectionStart = el.selectionEnd = 4;
    onSearchInputPointerUp(input);
    vi.advanceTimersByTime(100);
    expect([el.selectionStart, el.selectionEnd]).toEqual([4, 4]);
  });

  it("arrastre con el campo enfocado: se respeta la selección parcial", () => {
    const el = fakeInput("pollo asado");
    tap(el, [11, 11]);
    const input = el as unknown as HTMLInputElement;
    onSearchInputPointerDown(input);
    el.selectionStart = 2;
    el.selectionEnd = 6;
    onSearchInputPointerUp(input);
    vi.advanceTimersByTime(100);
    expect([el.selectionStart, el.selectionEnd]).toEqual([2, 6]);
  });
});

describe("shouldBlurSearchOnClear", () => {
  afterEach(() => vi.unstubAllGlobals());
  it.each([[true], [false]])("cierra el teclado sólo con puntero táctil (%s)", (coarse) => {
    vi.stubGlobal("window", {
      matchMedia: (q: string) => ({ matches: q === "(pointer: coarse)" && coarse }),
    });
    expect(shouldBlurSearchOnClear()).toBe(coarse);
  });
});
