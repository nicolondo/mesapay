import { describe, expect, it } from "vitest";
import { attemptFor, refreshedList } from "./clientState";

describe("clave de cada intento de envío", () => {
  let n = 0;
  const key = () => `k${++n}`;
  it("reutiliza la clave sólo para el mismo texto", () => {
    const first = attemptFor(null, "hola", key);
    expect(attemptFor(first, "hola", key)).toBe(first);
    const edited = attemptFor(first, "hola!", key);
    expect(edited.key).not.toBe(first.key);
    expect(edited.text).toBe("hola!");
  });
  it("tras descartar el intento (éxito o conflicto) la clave es nueva aunque el texto se repita", () => {
    const first = attemptFor(null, "hola", key);
    expect(attemptFor(null, "hola", key).key).not.toBe(first.key);
  });
});

describe("refresco de la lista", () => {
  const items = (...ids: string[]) => ids.map(id => ({ id }));
  it("reemplaza todo lo cargado cuando el refresco lo cubre: lo excluido o filtrado desaparece", () => {
    expect(refreshedList(items("a", "b", "c"), items("d", "a", "c"), 3)).toEqual(items("d", "a", "c"));
    expect(refreshedList(items("a", "b"), items("a"), 2)).toEqual(items("a"));
  });
  it("con más cargado que el tope, conserva la cola sin duplicar", () => {
    expect(refreshedList(items("a", "b", "c", "d"), items("x", "a", "c"), 3)).toEqual(items("x", "a", "c", "d"));
    expect(refreshedList(items("a", "b", "c", "d"), items("d", "a", "b"), 3)).toEqual(items("d", "a", "b"));
  });
});
