// Lo que impide confirmar la revisión de una factura — LÓGICA PURA y UNA
// sola fuente de verdad: Confirmar actúa sobre el primero (en el mismo orden
// y con los mismos mensajes de siempre) y el progreso de la cabecera («N de
// M decisiones pendientes», «Siguiente pendiente») se deriva de la lista
// completa. No cambia ninguna decisión: solo las lee.
import { inNewBlock, similarNewLines, undecidedLines } from "./invoiceReviewDecision";
import type { CatalogIngredient, PreparedCatalog } from "./ingredientCandidates";
import { reviewLineQtyBase, type InvoiceReviewLine } from "./invoiceReviewLine";

export type ReviewBlocker =
  | { kind: "supplier" }
  | { kind: "noLines" }
  | { kind: "unallocatedConsumption" }
  | { kind: "ack" }
  | { kind: "undecided"; key: number }
  | { kind: "pair"; a: number; b: number }
  | { kind: "newBlock"; keys: number[] }
  | { kind: "alias" | "noName" | "qty" | "amounts"; key: number };

export function reviewBlockers(input: {
  /** Proveedor elegido o nombre de uno nuevo. */
  hasSupplier: boolean;
  lines: InvoiceReviewLine[];
  catalog: PreparedCatalog | CatalogIngredient[] | null;
  /** Hay impuesto al consumo del pie sin distribuir en las líneas. */
  unallocatedConsumption: boolean;
  needsAck: boolean;
  acked: boolean;
  /** Por línea (mismo orden): sus importes se pudieron resolver. */
  amountsReady: boolean[];
}): ReviewBlocker[] {
  const { lines, catalog } = input;
  const blockers: ReviewBlocker[] = [];
  if (!input.hasSupplier) blockers.push({ kind: "supplier" });
  if (lines.length === 0) blockers.push({ kind: "noLines" });
  if (input.unallocatedConsumption) blockers.push({ kind: "unallocatedConsumption" });
  if (input.needsAck && !input.acked) blockers.push({ kind: "ack" });
  for (const line of undecidedLines(lines, catalog)) blockers.push({ kind: "undecided", key: line.key });
  for (const pair of similarNewLines(lines)) blockers.push({ kind: "pair", a: pair.a, b: pair.b });
  const block = lines.filter(inNewBlock);
  if (block.length > 0) blockers.push({ kind: "newBlock", keys: block.map((line) => line.key) });
  lines.forEach((line, index) => {
    if (line.aliasUnavailable) blockers.push({ kind: "alias", key: line.key });
    if (!line.ingredientId && !line.ingredientName.trim()) blockers.push({ kind: "noName", key: line.key });
    if (reviewLineQtyBase(line) == null) blockers.push({ kind: "qty", key: line.key });
    if (!input.amountsReady[index] || line.taxPct == null) blockers.push({ kind: "amounts", key: line.key });
  });
  return blockers;
}
