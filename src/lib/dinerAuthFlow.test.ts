import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  consumeSignedInQuery,
  markDinerAuthReturn,
  peekDinerAuthReturn,
  takeDinerAuthReturn,
  withSignedInQuery,
} from "./dinerAuthFlow";
import { shouldRunAutoIdentify } from "./dinerAutoIdentify";

/** sessionStorage en memoria con la misma semántica (strings, null si falta). */
function memoryStorage() {
  const store = new Map<string, string>();
  return {
    store,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
  };
}

describe("marcador de retorno tras iniciar sesión", () => {
  const slug = "casa";
  let storage: ReturnType<typeof memoryStorage>;

  beforeEach(() => {
    storage = memoryStorage();
    vi.stubGlobal("sessionStorage", storage);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("autoidentifica una sola vez y sólo en el pedido de la mesa que lo dejó", () => {
    markDinerAuthReturn(slug, "/t/casa/menu?table=x", "ord-1");
    // Otra mesa u otro pedido: no.
    expect(shouldRunAutoIdentify(peekDinerAuthReturn(slug), "ord-2")).toBe(false);
    expect(shouldRunAutoIdentify(peekDinerAuthReturn(slug), null)).toBe(false);
    // Su pedido: sí, y al consumirlo ya no vuelve (recarga, atrás/adelante).
    expect(shouldRunAutoIdentify(peekDinerAuthReturn(slug), "ord-1")).toBe(true);
    expect(takeDinerAuthReturn(slug)?.returnTo).toBe("/t/casa/menu?table=x");
    expect(shouldRunAutoIdentify(peekDinerAuthReturn(slug), "ord-1")).toBe(false);
    expect(takeDinerAuthReturn(slug)).toBeNull();
  });

  it("sin pedido abierto al salir, no hay nada que autoidentificar", () => {
    markDinerAuthReturn(slug, "/t/casa/menu?table=x", null);
    expect(shouldRunAutoIdentify(peekDinerAuthReturn(slug), "ord-9")).toBe(false);
  });

  it("caduca a los 30 minutos y se borra", () => {
    vi.useFakeTimers();
    markDinerAuthReturn(slug, "/t/casa/menu", "ord-1");
    vi.advanceTimersByTime(30 * 60 * 1000 + 1);
    expect(peekDinerAuthReturn(slug)).toBeNull();
    expect(storage.store.size).toBe(0);
  });

  it("es por comercio y tolera un valor corrupto", () => {
    markDinerAuthReturn("otro", "/t/otro/menu", "ord-1");
    expect(peekDinerAuthReturn(slug)).toBeNull();
    storage.setItem(`mesapay:diner-auth-return:${slug}`, "{no es json");
    expect(peekDinerAuthReturn(slug)).toBeNull();
  });
});

describe("aviso de sesión iniciada", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("añade signedIn=1 conservando la mesa y el ancla", () => {
    expect(withSignedInQuery("/t/casa/menu?table=A%2BB#c")).toBe("/t/casa/menu?table=A%2BB&signedIn=1#c");
  });

  it("lo consume una vez y deja la URL de la mesa intacta", () => {
    let href = "https://x.test/t/casa/menu?signedIn=1&table=a";
    vi.stubGlobal("window", {
      get location() { return { href }; },
      history: { replaceState: (_: unknown, __: string, next: string) => { href = `https://x.test${next}`; } },
    });
    expect(consumeSignedInQuery()).toBe(true);
    expect(href).toBe("https://x.test/t/casa/menu?table=a");
    expect(consumeSignedInQuery()).toBe(false);
  });
});

// BLOQUEANTE de la revisión: la carta se cerraba sola con window.close() en
// pestañas abiertas por script o con historial de una entrada (QR desde la
// cámara, enlace del correo). Nada del flujo del comensal debe cerrar pestañas.
describe("la carta nunca cierra su pestaña", () => {
  const root = path.resolve(__dirname, "..");
  it.each([
    "app/t/[slug]/menu/MenuClient.tsx",
    "lib/dinerAuthFlow.ts",
    "app/t/[slug]/cuenta/DinerMagicWaitPoller.tsx",
    "app/t/[slug]/cuenta/entrar/DinerLogin.tsx",
    "app/t/[slug]/cuenta/enlace/[token]/page.tsx",
  ])("%s no llama a window.close()", (file) => {
    const src = readFileSync(path.join(root, file), "utf8");
    expect(src).not.toMatch(/\b(window|self|globalThis)\s*\.\s*close\s*\(/);
    expect(src).not.toMatch(/tryCloseAuxiliaryTab/);
  });
});
