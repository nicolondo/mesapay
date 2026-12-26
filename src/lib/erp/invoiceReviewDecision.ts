// Decisión sobre insumos parecidos en la revisión de una factura — LÓGICA
// PURA (navegador y pruebas). Una línea «por decidir» no se puede confirmar
// hasta que una persona elige un candidato, busca otro o dice «es un insumo
// nuevo»; un nombre nuevo que se parece a otro insumo vuelve a avisar.
import { chooseInvoiceIngredient } from "./invoiceReviewAlias";
import { selectReviewIngredient, type InvoiceReviewLine } from "./invoiceReviewLine";
import {
  similarNewEntries,
  unacknowledgedStrongCandidates,
  type CatalogIngredient,
  type IngredientCandidate,
  type PreparedCatalog,
} from "./ingredientCandidates";
import type { AiLineDecision } from "./invoiceCandidateAiShared";

/** «Es este»: lo elige una persona → se recuerda para el proveedor. */
export function chooseCandidate(
  line: InvoiceReviewLine,
  ingredient: { id: string; name: string; measureKind: InvoiceReviewLine["measureKind"] },
): InvoiceReviewLine {
  return { ...chooseInvoiceIngredient(line, ingredient), pendingDecision: false, confirmedNew: false};
}

/** «Es un insumo nuevo»: nombre limpio propuesto y los parecidos que vio, confirmados como distintos. */
export function confirmNewIngredient(line: InvoiceReviewLine, cleanName: string): InvoiceReviewLine {
  return {
    ...chooseInvoiceIngredient(line, { id: null, name: cleanName, measureKind: line.measureKind }),
    pendingDecision: false,
    confirmedNew: true,
    acknowledgedIds: [...new Set([...(line.acknowledgedIds ?? []), ...(line.candidates ?? []).map((c) => c.id)])],
  };
}

/** Volver a mostrar los parecidos (deshace «es nuevo» o una elección). */
export function reopenDecision(line: InvoiceReviewLine): InvoiceReviewLine {
  return {
    ...selectReviewIngredient(line, { id: null, name: line.ingredientName, measureKind: line.measureKind }),
    pendingDecision: true,
    confirmedNew: false,
    rememberMatch: false,
    acknowledgedIds: [],
  };
}

/** «Es distinto» frente a un parecido del nombre nuevo. */
export function acknowledgeDistinct(line: InvoiceReviewLine, ids: string[]): InvoiceReviewLine {
  return { ...line, confirmedNew: true, acknowledgedIds: [...new Set([...(line.acknowledgedIds ?? []), ...ids])] };
}

/**
 * Aplica la recomendación de la IA a una línea TODAVÍA por decidir (nunca
 * pisa lo que una persona ya eligió). La IA nunca empareja: solo marca y
 * ordena el candidato que sugiere; decide una persona.
 */
export function applyAiDecision(line: InvoiceReviewLine, decision: AiLineDecision): InvoiceReviewLine {
  const open = line.pendingDecision || inNewBlock(line);
  if (!open || line.manuallySelected || decision.sourceLineIndex !== line.sourceLineIndex) return line;
  const candidate = decision.ingredientId ? line.candidates?.find((c) => c.id === decision.ingredientId) : undefined;
  if (!candidate) return { ...line, aiSuggestion: null };
  const suggestion = {
    verdict: decision.verdict, ingredientId: decision.ingredientId, confidence: decision.confidence, reason: decision.reason,
  };
  // El sugerido sube al primer lugar, salvo que otro tenga el mismo nombre exacto.
  const others = (line.candidates ?? []).filter((c) => c.id !== candidate.id);
  const lead = decision.verdict === "same" || decision.verdict === "same_other_presentation";
  const candidates = lead && !others.some((c) => c.sameCore) ? [candidate, ...others] : line.candidates;
  return { ...line, aiSuggestion: suggestion, candidates };
}

/**
 * Parecidos FUERTES del nombre que se va a crear (y del texto de la factura)
 * que la persona aún no confirmó como distintos. Misma regla que la barrera
 * del servidor, para avisar antes de enviar.
 */
export function newNameWarnings(
  line: InvoiceReviewLine,
  catalog: PreparedCatalog | CatalogIngredient[] | null,
): IngredientCandidate[] {
  if (!catalog || line.ingredientId || !line.ingredientName.trim()) return [];
  const items = Array.isArray(catalog) ? catalog : catalog.items.map((entry) => entry.item);
  // El nombre exacto se reutiliza (o choca con su propio mensaje): no es un duplicado.
  if (items.some((item) => item.name === line.ingredientName.trim())) return [];
  const texts = [line.ingredientName, ...(line.sourceDescription ? [line.sourceDescription] : [])];
  return unacknowledgedStrongCandidates(texts, catalog, line.confirmedNew ? line.acknowledgedIds ?? [] : []);
}

/**
 * Bloque «N insumos nuevos por crear»: líneas que crearían un insumo, sin
 * parecidos que decidir una a una y todavía sin la confirmación explícita.
 */
export function inNewBlock(line: InvoiceReviewLine): boolean {
  return !line.ingredientId && !line.confirmedNew && !line.pendingDecision;
}

/** «Crear estos N insumos»: confirma las líneas del bloque (y da por vistos sus «mismo tipo»). */
export function confirmNewBlock(lines: InvoiceReviewLine[], keys: Set<number>): InvoiceReviewLine[] {
  return lines.map((line) => (keys.has(line.key) && inNewBlock(line) && line.ingredientName.trim()
    ? {
      ...line,
      confirmedNew: true,
      rememberMatch: false,
      acknowledgedIds: [...new Set([...(line.acknowledgedIds ?? []), ...(line.candidates ?? []).map((c) => c.id)])],
    }
    : line));
}

/** Dos líneas nuevas de la factura que parecen el mismo insumo (`b` va después de `a`). */
export type SimilarNewLinePair = { a: number; b: number; sameName: boolean; exactName: boolean };

/**
 * Líneas NUEVAS de la factura que parecen el mismo insumo entre sí («Limon
 * tahiti» y «Limon taiti», o el mismo nombre con otra medida): crearían dos.
 * Misma regla que la barrera del servidor (`similarNewEntries`).
 */
export function similarNewLines(lines: InvoiceReviewLine[]): SimilarNewLinePair[] {
  const creating = lines.filter((l) => !l.ingredientId && !l.pendingDecision && l.ingredientName.trim());
  const index = new Map(creating.map((l, i) => [l.key, i]));
  const pairs = similarNewEntries(creating.map((l) => ({
    name: l.ingredientName,
    measureKind: l.measureKind,
    distinctFrom: (l.distinctFromKeys ?? []).flatMap((key) => (index.has(key) ? [index.get(key)!] : [])),
  })));
  return pairs.map((p) => ({ a: creating[p.otherIndex].key, b: creating[p.index].key, sameName: p.sameName, exactName: p.exactName }));
}

/** «Son dos insumos distintos»: la línea `b` deja de avisar frente a `a`. */
export function markDistinctLines(line: InvoiceReviewLine, otherKey: number): InvoiceReviewLine {
  return { ...line, distinctFromKeys: [...new Set([...(line.distinctFromKeys ?? []), otherKey])] };
}

/** «Es uno solo»: la línea usa el nombre y la medida de la otra (se crea uno). */
export function sameAsLine(line: InvoiceReviewLine, other: InvoiceReviewLine): InvoiceReviewLine {
  return chooseInvoiceIngredient(line, { id: null, name: other.ingredientName, measureKind: other.measureKind });
}

/**
 * Filas del bloque listas para «Crear estos N insumos»: con nombre, sin un
 * parecido del catálogo sin resolver y sin otra línea nueva que parezca la
 * misma. Las demás se quedan en el bloque, con su aviso.
 */
export function newBlockReady(
  lines: InvoiceReviewLine[],
  catalog: PreparedCatalog | CatalogIngredient[] | null,
): InvoiceReviewLine[] {
  const paired = new Set(similarNewLines(lines).flatMap((p) => [p.a, p.b]));
  return lines.filter((l) => inNewBlock(l) && l.ingredientName.trim() && !paired.has(l.key)
    && newNameWarnings(l, catalog).length === 0);
}

/** Líneas que impiden confirmar: por decidir, o un nombre nuevo con parecidos sin confirmar. */
export function undecidedLines(
  lines: InvoiceReviewLine[],
  catalog: PreparedCatalog | CatalogIngredient[] | null,
): InvoiceReviewLine[] {
  return lines.filter((line) => line.pendingDecision || (!inNewBlock(line) && newNameWarnings(line, catalog).length > 0));
}

/** El servidor encontró parecidos al confirmar (otra pestaña, otra factura): la línea vuelve a por decidir. */
export function applyServerSimilar(line: InvoiceReviewLine, candidates: IngredientCandidate[]): InvoiceReviewLine {
  const known = new Map((line.candidates ?? []).map((c) => [c.id, c]));
  for (const c of candidates) known.set(c.id, c);
  return {
    ...line,
    candidates: [...known.values()],
    pendingDecision: true,
    confirmedNew: false,
    acknowledgedIds: [],
    rememberMatch: false,
  };
}

/**
 * Insumos distintos que crearían estas líneas: dos líneas con el mismo
 * nombre (sin importar mayúsculas ni tildes) y la misma medida crean uno
 * solo («Es uno solo»). Cada línea sin nombre cuenta aparte.
 */
export function distinctNewIngredients(lines: InvoiceReviewLine[]): number {
  const seen = new Set<string>();
  let unnamed = 0;
  for (const line of lines) {
    const name = line.ingredientName.trim().toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ");
    if (!name) unnamed += 1;
    else seen.add(`${line.measureKind}|${name}`);
  }
  return seen.size + unnamed;
}

/**
 * Una línea ya confirmada como nueva que, al renombrarla, se parece a otra
 * línea nueva vuelve al bloque «insumos nuevos por crear», donde se decide
 * «uno solo o dos» (lo mismo que hace Confirmar, pero en cuanto ocurre).
 * Sin cambios devuelve el mismo arreglo.
 */
export function returnSimilarToBlock(lines: InvoiceReviewLine[]): InvoiceReviewLine[] {
  const byKey = new Map(lines.map((l) => [l.key, l]));
  const back = new Set(similarNewLines(lines)
    .filter((p) => !inNewBlock(byKey.get(p.a)!) && !inNewBlock(byKey.get(p.b)!))
    .map((p) => p.b));
  return back.size === 0 ? lines : lines.map((l) => (back.has(l.key) ? { ...l, confirmedNew: false } : l));
}
