// Emparejamiento de una factura de compra extraída con el catálogo del
// comercio (ERP A2.5) — LÓGICA PURA, sin DB ni IA. El caller precarga
// proveedores, insumos y lista de precios; acá se decide qué está
// emparejado y qué se sugiere crear. Nada se persiste — es insumo de la
// pantalla de revisión.
import type { PurchaseInvoiceExtraction, PurchaseInvoiceLineType } from "@/lib/anthropic";
import {
  findIngredientCandidates,
  prepareCatalog,
  type IngredientCandidate,
  type PreparedCatalog,
} from "./ingredientCandidates";

/** Normaliza para comparar: minúsculas, sin acentos, sin puntuación extra. */
export function fold(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Exact supplier aliases intentionally keep punctuation: "1/2 L" and "1.2 L"
 * or distinct supplier SKUs must never collapse into one learned product.
 */
export function normalizeInvoiceAlias(description: string): string {
  return description
    .normalize("NFKC")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export const MAX_INVOICE_ALIAS_LENGTH = 500;

const LOW_CONFIDENCE = 0.7;

export type SupplierRef = { id: string; name: string; nit?: string | null };
export type IngredientRef = {
  id: string;
  name: string;
  measureKind: "mass" | "volume" | "count";
  /** false = archivado: solo se propone como candidato, nunca se empareja solo. */
  active?: boolean;
  formerNames?: string[];
};
/** Presentación de un insumo para un proveedor (lista de precios A0/A2). */
export type PriceListRef = {
  supplierId: string;
  ingredientId: string;
  supplierItemId: string;
  presentationLabel: string;
  contentQty: number;
  lastPriceCents: number | null;
};

export type SupplierMatch =
  | { kind: "matched"; supplier: SupplierRef }
  | { kind: "suggest_create"; name: string; nit: string | null };

export type LineMatch = {
  line: PurchaseInvoiceLineType;
  /** Index in the saved extraction, never the mutable review row position. */
  sourceLineIndex?: number;
  lowConfidence: boolean;
  matchSource?: "alias" | "name";
  /** A remembered target exists but is archived or outside the usable catalog. */
  aliasUnavailable?: boolean;
  ingredient:
    | { kind: "matched"; ingredient: IngredientRef }
    | { kind: "suggest_create"; name: string };
  /** Presentación sugerida si el insumo emparejado ya la tiene con este proveedor. */
  suggestedPresentation: PriceListRef | null;
  /**
   * auto = emparejado solo (alias recordado o el mismo nombre);
   * decide = hay insumos parecidos y una persona debe elegir o confirmar
   * «es nuevo»; new = nada parecido (o solo del mismo tipo): va al bloque de
   * insumos nuevos, que también exige confirmación.
   */
  decision?: "auto" | "decide" | "new";
  /** Insumos parecidos (también archivados), del más al menos probable. */
  candidates?: IngredientCandidate[];
  /** Nombre limpio propuesto si resulta ser un insumo nuevo. */
  cleanName?: string;
};

export type InvoiceAliasRef = {
  supplierId: string;
  normalizedDescription: string;
  /** Null retains a blocked alias without exposing an unusable ingredient. */
  ingredientId: string | null;
};

export type InvoiceMatch = {
  supplier: SupplierMatch;
  lines: LineMatch[];
  /** Total recomputado desde las líneas (NO se confía en el total de la factura). */
  computedTotalCents: number;
};

/**
 * Similitud por tokens, SOLO para el nombre del proveedor: 1 si un nombre
 * contiene al otro o comparten todos los tokens del más corto. Los insumos
 * usan el buscador de `ingredientCandidates` (esta regla emparejaba solas
 * subrecetas y tamaños distintos).
 */
function nameSimilar(a: string, b: string): boolean {
  const fa = fold(a);
  const fb = fold(b);
  if (!fa || !fb) return false;
  if (fa === fb || fa.includes(fb) || fb.includes(fa)) return true;
  const ta = new Set(fa.split(" "));
  const tb = new Set(fb.split(" "));
  const [short, long] = ta.size <= tb.size ? [ta, tb] : [tb, ta];
  // Todos los tokens del nombre corto (≥3 chars) presentes en el largo.
  const meaningful = [...short].filter((t) => t.length >= 3);
  if (meaningful.length === 0) return false;
  return meaningful.every((t) => long.has(t));
}

function matchSupplier(
  extraction: PurchaseInvoiceExtraction,
  suppliers: SupplierRef[],
  selectedSupplierId?: string,
): { match: SupplierMatch; aliasSupplierId: string | null } {
  const nit = extraction.supplierNit?.replace(/\D/g, "") || null;
  const unresolved = {
    match: { kind: "suggest_create" as const, name: extraction.supplierName ?? "", nit },
    aliasSupplierId: null,
  };
  const resolved = (supplier: SupplierRef, trusted: boolean) => ({
    match: { kind: "matched" as const, supplier },
    aliasSupplierId: trusted ? supplier.id : null,
  });
  if (selectedSupplierId !== undefined) {
    const selected = suppliers.find((s) => s.id === selectedSupplierId);
    return selected ? resolved(selected, true) : unresolved;
  }
  if (nit) {
    const byNit = suppliers.filter((s) => (s.nit ?? "").replace(/\D/g, "") === nit);
    if (byNit.length) return resolved(byNit[0], byNit.length === 1);
  }
  if (extraction.supplierName) {
    const name = normalizeInvoiceAlias(extraction.supplierName);
    const exact = suppliers.filter((s) => normalizeInvoiceAlias(s.name) === name);
    if (exact.length) {
      const supplierNit = (exact[0].nit ?? "").replace(/\D/g, "");
      return resolved(exact[0], exact.length === 1 && (!nit || !supplierNit || nit === supplierNit));
    }
    const byName = suppliers.find((s) => nameSimilar(s.name, extraction.supplierName!));
    if (byName) return resolved(byName, false);
  }
  return unresolved;
}

function matchLine(
  line: PurchaseInvoiceLineType,
  ingredients: IngredientRef[],
  catalog: PreparedCatalog,
  priceList: PriceListRef[],
  supplierId: string | null,
  alias: InvoiceAliasRef | undefined,
  supplierAliases: { text: string; ingredientId: string }[],
  candidateLimit?: number,
): LineMatch {
  const lowConfidence = line.confidence < LOW_CONFIDENCE;
  const search = findIngredientCandidates(line.description, catalog, {
    limit: candidateLimit,
    supplier: supplierId == null ? undefined : {
      ingredientIds: priceList.filter((p) => p.supplierId === supplierId).map((p) => p.ingredientId),
      aliases: supplierAliases,
    },
  });
  // Un alias recordado manda. Si su insumo ya no sirve, NO se cae a otro
  // parecido: la línea queda por decidir con sus candidatos.
  const aliased = alias ? ingredients.find((i) => i.id === alias.ingredientId && i.active !== false) : undefined;
  const auto = alias ? aliased : search.auto ? ingredients.find((i) => i.id === search.auto!.id) : undefined;
  if (!auto) {
    // Por decidir una a una solo con un parecido real; con nada parecido, o
    // solo del «mismo tipo de producto», va al bloque de insumos nuevos (que
    // también exige confirmación y muestra esos parecidos).
    const decision = alias || search.candidates.some((c) => !c.reasons.includes("same_kind")) ? "decide" : "new";
    return {
      line,
      lowConfidence,
      ingredient: { kind: "suggest_create", name: search.cleanName || line.description },
      suggestedPresentation: null,
      decision,
      candidates: search.candidates,
      cleanName: search.cleanName || line.description,
      ...(alias ? { aliasUnavailable: true } : {}),
    };
  }
  // Presentación del proveedor emparejado para este insumo (si existe).
  const pres =
    supplierId != null
      ? (priceList.find(
          (p) => p.ingredientId === auto.id && p.supplierId === supplierId,
        ) ?? null)
      : null;
  const { active: _active, ...ingredient } = auto;
  void _active;
  return {
    line,
    lowConfidence,
    matchSource: alias ? "alias" : "name",
    ingredient: { kind: "matched", ingredient },
    suggestedPresentation: pres,
    decision: "auto",
    candidates: search.candidates,
    cleanName: search.cleanName || line.description,
  };
}

/** Total de una línea: el explícito o cantidad × precio unitario (enteros). */
export function lineTotalCents(line: PurchaseInvoiceLineType): number {
  if (line.lineTotalCents != null) return line.lineTotalCents;
  if (line.unitPriceCents != null) {
    return Math.round(line.quantity * line.unitPriceCents);
  }
  return 0;
}

export type MatchContext = {
  suppliers: SupplierRef[];
  /** Todo el catálogo del comercio; los archivados con `active: false`. */
  ingredients: IngredientRef[];
  priceList: PriceListRef[];
  aliases?: InvoiceAliasRef[];
  /** Todos los textos ya asociados de los proveedores (pista para candidatos). */
  supplierAliases?: { supplierId: string; text: string; ingredientId: string }[];
};

/** Empareja la factura completa. El total se recomputa desde las líneas. */
export function matchInvoice(
  extraction: PurchaseInvoiceExtraction,
  ctx: MatchContext,
  selectedSupplierId?: string,
  /** Candidatos por línea (la recomendación con IA pide más). */
  candidateLimit?: number,
): InvoiceMatch {
  const { match: supplier, aliasSupplierId } = matchSupplier(extraction, ctx.suppliers, selectedSupplierId);
  const supplierId = supplier.kind === "matched" ? supplier.supplier.id : null;
  const aliases = new Map(
    (ctx.aliases ?? []).filter((alias) => alias.supplierId === aliasSupplierId)
      .map((alias) => [alias.normalizedDescription, alias]),
  );
  // A reviewed supplier mapping always wins. A former catalog name
  // applies to this merchant only, on an exact, unambiguous match. Never
  // turn a similar size or spelling into an automatic invoice selection.
  const former = new Map<string, InvoiceAliasRef>();
  for (const item of ctx.ingredients) {
    for (const name of item.formerNames ?? []) {
      const key = normalizeInvoiceAlias(name);
      const previous = former.get(key);
      const ambiguous = previous && previous.ingredientId !== item.id;
      former.set(key, { supplierId: "", normalizedDescription: key,
        ingredientId: ambiguous || item.active === false ? null : item.id });
    }
  }
  const catalog = prepareCatalog(ctx.ingredients);
  for (const { item, parsed, former: parsedNames } of catalog.items) {
    const name = normalizeInvoiceAlias(item.name);
    const conflict = former.get(name);
    if (conflict && conflict.ingredientId !== item.id) conflict.ingredientId = null;
    for (const [i, old] of (item.formerNames ?? []).entries()) {
      const entry = former.get(normalizeInvoiceAlias(old))!;
      const identity = parsedNames[i].identity;
      if (identity && (catalog.identities.get(identity) ?? 0) > Number(parsed.identity === identity)) entry.ingredientId = null;
    }
  }
  const supplierAliases = (ctx.supplierAliases ?? [])
    .filter((alias) => alias.supplierId === supplierId)
    .map(({ text, ingredientId }) => ({ text, ingredientId }));
  const lines = extraction.lines.map((line, sourceLineIndex) => ({
    ...matchLine(line, ctx.ingredients, catalog, ctx.priceList, supplierId,
      aliases.get(normalizeInvoiceAlias(line.description)) ?? former.get(normalizeInvoiceAlias(line.description)), supplierAliases, candidateLimit),
    sourceLineIndex,
  }));
  const computedTotalCents = lines.reduce(
    (a, m) => a + lineTotalCents(m.line),
    0,
  );
  return { supplier, lines, computedTotalCents };
}

/**
 * Sanea la salida de la IA antes de matchear: recorta descripciones,
 * descarta líneas sin descripción / cantidad ≤ 0 / sin ningún precio.
 */
export function normalizeExtraction(
  raw: PurchaseInvoiceExtraction,
): PurchaseInvoiceExtraction {
  const lines = raw.lines
    .map((l) => ({ ...l, description: l.description.trim() }))
    .filter(
      (l) =>
        l.description.length > 0 &&
        l.quantity > 0 &&
        (l.unitPriceCents != null || l.lineTotalCents != null),
    );
  return { ...raw, lines };
}
