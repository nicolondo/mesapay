import { afterEach, describe, expect, it, vi } from "vitest";
import { contentReady, onContentReady, pickVisibleLink, restoreScrollTop } from "./scrollerHistory";

function fixture(height = 1500) {
  const panel = Object.assign(new EventTarget(), {
    scrollTop: 0, scrollHeight: height, clientHeight: 100,
  });
  let mutation: (() => void) | undefined;
  const disconnect = vi.fn(() => { mutation = undefined; });
  vi.stubGlobal("MutationObserver", class {
    constructor(retry: () => void) { mutation = retry; }
    observe() {}
    disconnect = disconnect;
  });
  const listen = vi.spyOn(panel, "addEventListener");
  const restore = () => restoreScrollTop(panel as unknown as HTMLElement, 987);
  return { panel, restore, listen, disconnect, refresh: () => mutation?.() };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("restoreScrollTop", () => {
  it("restores immediately without installing input listeners", () => {
    const { panel, restore, listen } = fixture();
    expect(restore()).toBeUndefined();
    expect(panel.scrollTop).toBe(987);
    expect(listen).not.toHaveBeenCalled();
  });

  it("ignores its own scroll event and restores after the loading fallback grows", () => {
    const { panel, restore, listen, refresh, disconnect } = fixture(200);
    restore();
    expect(panel.scrollTop).toBe(100);
    expect(listen).toHaveBeenCalledWith("touchstart", expect.any(Function), expect.objectContaining({ passive: true }));
    panel.dispatchEvent(new Event("scroll"));
    panel.scrollHeight = 2000;
    refresh();
    expect(panel.scrollTop).toBe(987);
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("stops retrying an unreachable offset even when SSE keeps refreshing", () => {
    vi.useFakeTimers();
    const { panel, restore, refresh, disconnect } = fixture(200);
    restore();
    for (let i = 0; i < 8; i++) {
      vi.advanceTimersByTime(250);
      refresh();
    }
    expect(disconnect).toHaveBeenCalledOnce();
    panel.scrollHeight = 2000;
    refresh();
    expect(panel.scrollTop).toBe(100);
  });

  it.each(["scroll", "mutation"])("respects an external movement detected by %s", event => {
    const { panel, restore, refresh, disconnect } = fixture(200);
    restore();
    panel.scrollTop = 23;
    if (event === "scroll") panel.dispatchEvent(new Event("scroll"));
    refresh();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(panel.scrollTop).toBe(23);
  });
});

describe("restoreScrollTop avisa de cada intento", () => {
  it("llama a onApplied en el primero y en cada reintento", () => {
    const { panel, refresh } = fixture(200);
    const onApplied = vi.fn();
    restoreScrollTop(panel as unknown as HTMLElement, 987, onApplied);
    expect(onApplied).toHaveBeenCalledOnce();
    panel.scrollHeight = 2000;
    refresh();
    expect(onApplied).toHaveBeenCalledTimes(2);
  });
});

describe("aviso de contenido listo", () => {
  it("despierta a quien esté esperando, y sólo mientras esté suscrito", () => {
    const first = vi.fn();
    const second = vi.fn();
    const forgetFirst = onContentReady(first);
    onContentReady(second);
    contentReady();
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
    forgetFirst();
    contentReady();
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledTimes(2);
  });

  it("una pantalla que arrancó vacía alcanza su posición al avisar", () => {
    vi.useFakeTimers();
    const { panel, restore, disconnect } = fixture(200);
    restore();
    expect(panel.scrollTop).toBe(100); // recortado: la lista está vacía
    // El plazo del mecanismo es el de siempre y se agota.
    vi.advanceTimersByTime(1600);
    expect(disconnect).toHaveBeenCalledOnce();
    // Llegan las filas: el intento NUEVO sí alcanza.
    panel.scrollHeight = 2000;
    restore();
    expect(panel.scrollTop).toBe(987);
  });
});

describe("pickVisibleLink", () => {
  /** Un enlace con caja (visible) o sin ella (oculto por CSS). */
  const link = (top: number | null) => ({
    getClientRects: () => (top === null ? [] : [{ top }]),
    getBoundingClientRect: () => ({ top }),
  });
  const panel = (links: unknown[]) => {
    // CSS.escape no existe en el entorno de pruebas (node).
    vi.stubGlobal("CSS", { escape: (value: string) => value });
    return {
      querySelectorAll: () => links,
      getBoundingClientRect: () => ({ top: 0 }),
    } as unknown as HTMLElement;
  };

  it("se salta la copia oculta y toma la visible", () => {
    const oculta = link(null);
    const visible = link(120);
    expect(pickVisibleLink(panel([oculta, visible]), "/x")).toBe(visible);
  });

  it("con varias visibles toma la más cercana al borde del panel", () => {
    const lejos = link(900);
    const cerca = link(40);
    expect(pickVisibleLink(panel([lejos, cerca]), "/x")).toBe(cerca);
  });

  it("devuelve null si no hay ninguna visible", () => {
    expect(pickVisibleLink(panel([link(null)]), "/x")).toBeNull();
    expect(pickVisibleLink(panel([]), "/x")).toBeNull();
  });
});
