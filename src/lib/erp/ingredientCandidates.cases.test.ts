// Tabla de casos del buscador de insumos parecidos (queja del dueño: las
// facturas con IA duplicaban insumos que ya existían con otro nombre).
//
//   (a) MISMO insumo con otro nombre → debe salir como candidato; solo se
//       empareja solo si es el MISMO NOMBRE normalizado (y entonces, con ese);
//   (b) variante DISTINTA → nunca automático, siempre «por decidir» con la
//       diferencia a la vista;
//   (c) sin relación → sin candidatos;
//   (d) parecidos absurdos (pulpa/pulpo, «salsa» sola…) → nunca fuertes.
// Más los pares del banco de pruebas real (marcas públicas).
import { afterAll, describe, expect, it } from "vitest";
import { findIngredientCandidates, parseItemName, prepareCatalog } from "./ingredientCandidates";
import {
  ABSURD, BACKGROUND, INTERPRETED, INVOICE_TEXTS, NEVER_AUTO, NOISE, SAME_WRITING, REAL_DUPLICATES, REAL_VARIANTS, SAME, UNRELATED, VARIANTS, catalogOf,
} from "./ingredientCandidates.fixtures";

const summary = {
  same: { total: SAME.length, detected: 0, strong: 0, auto: 0, wrongAuto: 0, misses: [] as string[] },
  variants: { total: VARIANTS.length + REAL_VARIANTS.length, shown: 0, autoLeaks: 0, hidden: [] as string[] },
  unrelated: { total: UNRELATED.length, clean: 0, noisy: [] as string[] },
  absurd: { total: ABSURD.length, strong: 0, weak: 0 },
};

/** Catálogo con los nombres reales públicos: frecuencias más parecidas a un comercio real. */
const REAL_BACKGROUND = [
  ...BACKGROUND,
  ...REAL_DUPLICATES.map((p) => p.target), ...REAL_VARIANTS.map((p) => p.variant), ...ABSURD.map((p) => p.other),
];

afterAll(() => {
  console.log(`[tabla-insumos] ${JSON.stringify(summary)}`);
});

const sameName = (a: string, b: string) => parseItemName(a).identity === parseItemName(b).identity;

describe("(a2) hace falta interpretar: se ve, pero nunca automático", () => {
  it.each(INTERPRETED)("$text → $target", ({ target, text }) => {
    const catalog = prepareCatalog(catalogOf([...BACKGROUND, target]));
    const id = catalog.items.find((entry) => entry.item.name === target)!.item.id;
    const result = findIngredientCandidates(text, catalog);
    expect(result.auto, `${text} no debe emparejarse solo con ${target}`).toBeNull();
    expect(result.candidates.map((c) => c.id), `${text} debe mostrar ${target}`).toContain(id);
  });
});

describe("(a3) literal: raíces, plurales, palabras que cuentan y fracciones nunca son automático", () => {
  it.each(NEVER_AUTO)("$text ↛ $target", ({ target, text }) => {
    const catalog = prepareCatalog(catalogOf([...BACKGROUND, target]));
    expect(findIngredientCandidates(text, catalog).auto, `${text} no debe emparejarse solo con ${target}`).toBeNull();
  });
  it.each(SAME_WRITING)("$text → $target (misma escritura)", ({ target, text }) => {
    const catalog = prepareCatalog(catalogOf([...BACKGROUND, target]));
    expect(findIngredientCandidates(text, catalog).auto?.name).toBe(target);
  });
});

describe("(a) mismo insumo con otro nombre", () => {
  it.each(SAME)("$text → $target", ({ target, text }) => {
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
    // Automático solo con el mismo nombre normalizado, y con ese insumo.
    if (result.auto) {
      expect(result.auto.id).toBe(id);
      expect(sameName(text, target), `${text} no es el mismo nombre que ${target}`).toBe(true);
    }
  });
});

describe("(b) variantes distintas: nunca automático; si sale, con la diferencia a la vista", () => {
  const all = [
    ...VARIANTS.map((v) => ({ ...v, mustShow: false, catalog: [v.variant, ...NOISE.filter((n) => n !== v.variant)] })),
    ...REAL_VARIANTS.map((v) => ({ ...v, mustShow: v.mustShow === true, catalog: [...new Set([...REAL_BACKGROUND, v.variant])] })),
  ];
  it.each(all)("$text ≠ $variant", ({ variant, text, mustShow, catalog: names }) => {
    const catalog = prepareCatalog(catalogOf(names));
    const id = catalog.items.find((entry) => entry.item.name === variant)!.item.id;
    const result = findIngredientCandidates(text, catalog);
    const hit = result.candidates.find((c) => c.id === id);
    if (hit) summary.variants.shown++;
    else summary.variants.hidden.push(`${text} ≠ ${variant}`);
    if (result.auto?.id === id) summary.variants.autoLeaks++;
    expect(result.auto?.id, `${text} NUNCA debe emparejarse solo con ${variant}`).not.toBe(id);
    if (mustShow) expect(hit, `${text} debe quedar «por decidir» frente a ${variant}`).toBeTruthy();
    if (hit) {
      expect(hit.conflicts.length, `${text} frente a ${variant} debe decir en qué difiere`).toBeGreaterThan(0);
      expect(hit.looksSame).toBe(false);
    }
  });
});

describe("(c) sin relación: sin candidatos (salvo «mismo tipo de producto», débil)", () => {
  it.each(UNRELATED)("%s", (text) => {
    const result = findIngredientCandidates(text, prepareCatalog(catalogOf(BACKGROUND)));
    const real = result.candidates.filter((c) => !c.reasons.includes("same_kind"));
    if (result.candidates.length === 0) summary.unrelated.clean++;
    else summary.unrelated.noisy.push(`${text} → ${result.candidates.map((c) => c.name).join(", ")}`);
    expect(real.map((c) => c.name)).toEqual([]);
    expect(result.candidates.some((c) => c.strong)).toBe(false);
    expect(result.auto).toBeNull();
  });
});

describe("textos típicos de factura (banco de pruebas real, marcas públicas)", () => {
  it.each(INVOICE_TEXTS)("$text", ({ text, catalog: names, expect: kind, target }) => {
    // Solo nombres del catálogo real (sin el fondo genérico de esta tabla).
    const real = [...REAL_DUPLICATES.map((p) => p.target), ...REAL_VARIANTS.map((p) => p.variant), ...ABSURD.map((p) => p.other)];
    const catalog = prepareCatalog(catalogOf([...new Set([...real, ...names])]));
    const result = findIngredientCandidates(text, catalog);
    const hit = target ? result.candidates.find((c) => c.name === target) : undefined;
    expect(result.auto, `${text} no debe emparejarse solo`).toBeNull();
    if (kind === "same") expect(hit, `${text} → ${target}`).toMatchObject({ strong: true, looksSame: true, reasons: expect.arrayContaining(["spelling"]) });
    if (kind === "variant") expect(hit && hit.conflicts.length > 0, `${text} → ${target} como variante`).toBe(true);
    if (kind === "kind") {
      expect(hit, `${text} → ${target} como «mismo tipo»`).toMatchObject({ strong: false, reasons: ["same_kind"] });
    }
    if (kind === "kinds") {
      const kinds = result.candidates.filter((c) => c.reasons.includes("same_kind")).map((c) => c.name);
      expect(kinds.length, `${text}: varios del mismo tipo`).toBeGreaterThanOrEqual(2);
      expect(result.candidates.some((c) => c.strong)).toBe(false);
    }
    if (kind === "none-ok") expect(result.candidates.some((c) => c.strong)).toBe(false);
  });
});

describe("(d) parecidos absurdos: nunca un candidato fuerte", () => {
  it.each(ABSURD)("$text ≁ $other", ({ other, text }) => {
    const catalog = prepareCatalog(catalogOf([...BACKGROUND, other]));
    const id = catalog.items.find((entry) => entry.item.name === other)!.item.id;
    const hit = findIngredientCandidates(text, catalog).candidates.find((c) => c.id === id);
    if (hit?.strong) summary.absurd.strong++;
    else if (hit) summary.absurd.weak++;
    expect(hit?.strong ?? false, `${text} no puede ser un candidato fuerte de ${other}`).toBe(false);
  });
});

describe("pares reales: duplicados que deben salir primero (o solos si es el mismo nombre)", () => {
  it.each(REAL_DUPLICATES)("$text → $target ($expect)", ({ target, text, expect: kind }) => {
    const catalog = prepareCatalog(catalogOf([...new Set([...REAL_BACKGROUND])].filter((n) => n !== text)));
    const id = catalog.items.find((entry) => entry.item.name === target)!.item.id;
    const result = findIngredientCandidates(text, catalog);
    if (kind === "auto") expect(result.auto?.id).toBe(id);
    else {
      expect(result.auto).toBeNull();
      // El primero es ese insumo (o uno con su mismo nombre, si el catálogo ya lo tiene repetido).
      const first = result.candidates[0];
      expect(first && (first.id === id || parseItemName(first.name).identity === parseItemName(target).identity),
        `${target} debe salir primero para ${text}`).toBe(true);
    }
  });
});
