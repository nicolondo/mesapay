// Tabla de casos del buscador de insumos parecidos (queja del dueño: las
// facturas con IA duplicaban insumos que ya existían con otro nombre).
//
// Tres grupos, cada uno con su resultado esperado:
//   (a) MISMO insumo con otro nombre → debe salir como candidato (y si sale
//       solo, nunca puede ser otro insumo);
//   (b) variante DISTINTA → nunca automático, siempre «por decidir»;
//   (c) sin relación → sin candidatos.
// Al final se imprime el resumen (cuántos de (a) se detectan, cuántos de (b)
// se colarían como automáticos — debe ser cero).
import { afterAll, describe, expect, it } from "vitest";
import { findIngredientCandidates, prepareCatalog } from "./ingredientCandidates";
import { BACKGROUND, NOISE, SAME, UNRELATED, VARIANTS, catalogOf } from "./ingredientCandidates.fixtures";

const summary = {
  same: { total: SAME.length, detected: 0, strong: 0, auto: 0, wrongAuto: 0, misses: [] as string[] },
  variants: { total: VARIANTS.length, shown: 0, autoLeaks: 0, leaks: [] as string[], hidden: [] as string[] },
  unrelated: { total: UNRELATED.length, clean: 0, noisy: [] as string[] },
};

afterAll(() => {
  // Resumen legible en la salida de la prueba (y como evidencia del informe).
  console.log(`[tabla-insumos] ${JSON.stringify(summary)}`);
});

describe("(a) mismo insumo con otro nombre", () => {
  it.each(SAME)("$text → $target", ({ target, text, auto }) => {
    const catalog = prepareCatalog(catalogOf([...BACKGROUND, target]));
    const id = catalog.items.find((entry) => entry.item.name === target)!.item.id;
    const result = findIngredientCandidates(text, catalog);
    const hit = result.candidates.find((c) => c.id === id);
    if (hit) summary.same.detected++;
    else summary.same.misses.push(`${text} → ${target}`);
    if (hit?.strong) summary.same.strong++;
    if (result.auto?.id === id) summary.same.auto++;
    if (result.auto && result.auto.id !== id) summary.same.wrongAuto++;
    expect(hit, `${text} debe proponer ${target}`).toBeTruthy();
    // Si algo se empareja solo, tiene que ser exactamente el insumo correcto.
    if (result.auto) expect(result.auto.id).toBe(id);
    if (auto) expect(result.auto?.id, `${text} debería emparejarse solo con ${target}`).toBe(id);
  });
});

describe("(b) variantes distintas: nunca automático", () => {
  it.each(VARIANTS)("$text ≠ $variant", ({ variant, text }) => {
    const catalog = prepareCatalog(catalogOf([variant, ...NOISE.filter((n) => n !== variant)]));
    const id = catalog.items.find((entry) => entry.item.name === variant)!.item.id;
    const result = findIngredientCandidates(text, catalog);
    const hit = result.candidates.find((c) => c.id === id);
    if (hit) summary.variants.shown++;
    else summary.variants.hidden.push(`${text} ≠ ${variant}`);
    if (result.auto) {
      summary.variants.autoLeaks++;
      summary.variants.leaks.push(`${text} → ${result.auto.name}`);
    }
    expect(result.auto, `${text} NUNCA debe emparejarse solo con ${variant}`).toBeNull();
    expect(hit, `${text} debe quedar «por decidir» frente a ${variant}`).toBeTruthy();
    // Y la pantalla debe poder decir por qué es una posible variante distinta.
    expect(hit!.conflicts.length + Number(!hit!.sameCore)).toBeGreaterThan(0);
  });
});

describe("(c) sin relación: sin candidatos", () => {
  it.each(UNRELATED)("%s", (text) => {
    const result = findIngredientCandidates(text, prepareCatalog(catalogOf(BACKGROUND)));
    if (result.candidates.length === 0) summary.unrelated.clean++;
    else summary.unrelated.noisy.push(`${text} → ${result.candidates.map((c) => c.name).join(", ")}`);
    expect(result.candidates.map((c) => c.name)).toEqual([]);
    expect(result.auto).toBeNull();
  });
});
