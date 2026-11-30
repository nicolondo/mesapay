import { afterEach, describe, expect, it, vi } from "vitest";
import { pickVisibleLink, restoreScrollTop, SCROLL_PENDING_ATTR } from "./scrollerHistory";

function fixture(height = 1500, pending = false) {
  const panel = Object.assign(new EventTarget(), {
    scrollTop: 0, scrollHeight: height, clientHeight: 100,
    // Lo que mira la restauración para saber si el contenido aún no está.
    pending,
    querySelector(selector: string) {
      return selector === `[${SCROLL_PENDING_ATTR}]` && panel.pending ? {} : null;
    },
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

describe("restoreScrollTop con contenido declarado pendiente", () => {
  it("no se rinde por tiempo mientras el listado dice que le falta contenido", () => {
    vi.useFakeTimers();
    const { panel, restore, refresh, disconnect } = fixture(200, true);
    restore();
    expect(panel.scrollTop).toBe(100); // recortado: la lista está vacía
    // Muy por encima del plazo normal: antes acá ya se había rendido.
    vi.advanceTimersByTime(2500);
    refresh();
    expect(disconnect).not.toHaveBeenCalled();
    // Llegan las filas y el listado quita la marca.
    panel.scrollHeight = 2000;
    panel.pending = false;
    refresh();
    expect(panel.scrollTop).toBe(987);
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("quitada la marca, vuelve a correr el plazo normal", () => {
    vi.useFakeTimers();
    const { panel, restore, refresh, disconnect } = fixture(200, true);
    restore();
    vi.advanceTimersByTime(5000);
    panel.pending = false;
    refresh(); // sigue sin alcanzar: la lista llegó vacía
    expect(disconnect).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1600);
    expect(disconnect).toHaveBeenCalledOnce();
    panel.scrollHeight = 2000;
    refresh();
    expect(panel.scrollTop).toBe(100);
  });

  it("deja de reintentar al llegar al tope duro aunque la marca siga puesta", () => {
    vi.useFakeTimers();
    const { panel, restore, refresh, disconnect } = fixture(200, true);
    restore();
    vi.advanceTimersByTime(10_000);
    expect(disconnect).toHaveBeenCalledOnce();
    panel.scrollHeight = 2000;
    panel.pending = false;
    refresh();
    expect(panel.scrollTop).toBe(100);
  });

  it("avisa de cada intento para que quien llama reintente lo suyo", () => {
    const { panel, refresh } = fixture(200);
    const onApplied = vi.fn();
    restoreScrollTop(panel as unknown as HTMLElement, 987, onApplied);
    expect(onApplied).toHaveBeenCalledOnce();
    panel.scrollHeight = 2000;
    refresh();
    expect(onApplied).toHaveBeenCalledTimes(2);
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
