// Retenciones de una compra MANUAL (la factura del proveedor al recibir la
// mercancía) — LÓGICA PURA, sin BD. La importan el formulario (sugerencia y
// resumen en vivo) y el servidor (validación antes de guardar).
//
// Regla de las compras recibidas por partes: las retenciones se practican en
// CADA recepción, sobre lo que llega en ella (es la factura de esa entrega):
//  · base de retefuente y reteICA = neto recibido después de descuentos, SIN
//    IVA ni impuesto al consumo; base de reteIVA = el IVA de la entrega;
//  · el umbral en UVT de cada concepto se mide contra la base de la entrega;
//  · lo practicado se SUMA a las retenciones de la compra
//    (`PurchaseOrder.retefuenteCents`…, y `receptionRetentionCents`), que es
//    lo que ya leen el asiento «Compras del día» (2365/2367/2368), la exógena
//    y los impuestos del período, y cuenta completo en la cuenta por pagar
//    desde esa entrega.
// Es el mismo motor de conceptos del resto del ERP (`computeRetentions`).
import { baseForKind, computeRetentions, type RetentionConceptInput } from "./retencionesCore";
import { retentionTopic } from "./retencionesCatalogo";

export const PURCHASE_RETENTION_KINDS = ["retefuente", "reteiva", "reteica"] as const;
export type PurchaseRetentionKind = (typeof PURCHASE_RETENTION_KINDS)[number];

export function isPurchaseRetentionKind(v: unknown): v is PurchaseRetentionKind {
  return typeof v === "string" && (PURCHASE_RETENTION_KINDS as readonly string[]).includes(v);
}

/** Base de la factura (o de la entrega) sobre la que se retiene. */
export type RetentionDoc = {
  /** Neto después de descuentos, sin IVA ni consumo. */
  baseCents: number;
  ivaCents: number;
  incCents: number;
};

export type PurchaseRetentionTotals = {
  retefuenteCents: number;
  reteIvaCents: number;
  reteIcaCents: number;
};

/** Una retención sugerida, con lo que la pantalla necesita para mostrarla. */
export type SuggestedPurchaseRetention = {
  conceptId: string;
  kind: PurchaseRetentionKind;
  name: string;
  rateBps: number;
  base: "subtotal" | "tax";
  baseCents: number;
  amountCents: number;
};

/**
 * El concepto de RETEFUENTE de una compra de insumos: el de «compras» si el
 * comercio lo tiene activo (por el catálogo o por el nombre,
 * `retentionTopic`); si no, el primero activo. A una factura se le aplica
 * UNO (no «compras» y «servicios» a la vez, aunque los dos estén activos
 * para los gastos); el operador cambia a otro desde «+ Agregar retención».
 */
export function pickPurchaseRetefuenteConcept<T extends Pick<RetentionConceptInput, "kind" | "name" | "catalogKey" | "manualOnly">>(
  concepts: readonly T[],
): T | null {
  const candidates = concepts.filter((c) => c.kind === "retefuente" && !c.manualOnly);
  return candidates.find((c) => retentionTopic(c) === "compras") ?? candidates[0] ?? null;
}

/** Base de un concepto: el IVA (reteIVA) o la base neta de la factura. */
export function retentionConceptBaseCents(concept: Pick<RetentionConceptInput, "base">, doc: Pick<RetentionDoc, "baseCents" | "ivaCents">): number {
  return concept.base === "tax" ? doc.ivaCents : doc.baseCents;
}

/** Monto con la tarifa del concepto (sin umbral): lo que se recalcula al editar la base. */
export function retentionAmountForRate(rateBps: number, baseCents: number): number {
  if (!(baseCents > 0) || !(rateBps > 0)) return 0;
  return Math.round((baseCents * rateBps) / 10_000);
}

/**
 * Retenciones SUGERIDAS para la factura con los conceptos ACTIVOS del
 * comercio y el umbral en UVT: una retefuente (la de compras), la reteIVA y
 * la reteICA activas. Sin conceptos activos (el comercio no es agente
 * retenedor) no sugiere nada.
 */
export function suggestPurchaseRetentions<T extends RetentionConceptInput & { active?: boolean }>(
  concepts: readonly T[],
  doc: Pick<RetentionDoc, "baseCents" | "ivaCents">,
  uvtCents: number,
): SuggestedPurchaseRetention[] {
  const active = concepts.filter((c) => c.active !== false && isPurchaseRetentionKind(c.kind));
  const picked: T[] = [];
  const retefuente = pickPurchaseRetefuenteConcept(active);
  if (retefuente) picked.push(retefuente);
  for (const kind of ["reteiva", "reteica"] as const) {
    const c = active.find((x) => x.kind === kind);
    if (c) picked.push(c);
  }
  const result = computeRetentions(picked, { subtotalCents: doc.baseCents, taxCents: doc.ivaCents }, uvtCents);
  const byId = new Map(picked.map((c) => [c.id, c]));
  return result.lines.map((l) => {
    const c = byId.get(l.conceptId)!;
    return {
      conceptId: c.id,
      kind: c.kind as PurchaseRetentionKind,
      name: c.name,
      rateBps: c.rateBps,
      base: c.base === "tax" ? "tax" : "subtotal",
      baseCents: retentionConceptBaseCents(c, doc),
      amountCents: l.amountCents,
    };
  });
}

/** Al añadir por tipo (sin concepto), el operador sólo conoce base e importe. */
export type PurchaseRetentionInput = Omit<SuggestedPurchaseRetention, "conceptId" | "name" | "rateBps"> & {
  conceptId: string | null;
  name: string | null;
  rateBps: number | null;
};

/**
 * Sólo para la operación que se está registrando. La cabecera manda.
 * Nunca repartir un ajuste entre varios conceptos ni completar entregas
 * anteriores con el catálogo de hoy.
 */
export function resolvePurchaseRetentionLines(
  totals: PurchaseRetentionTotals,
  doc: Pick<RetentionDoc, "baseCents" | "ivaCents">,
  lines: readonly PurchaseRetentionInput[],
  concepts: readonly (RetentionConceptInput & { active: boolean })[],
  uvtCents: number,
  invoice: boolean,
): PurchaseRetentionInput[] {
  const byId = new Map(concepts.map(c => [c.id, c]));
  // Un id perdido o ajeno invalida el vínculo. No sustituirlo por otro.
  if (lines.some(l => l.conceptId !== null && !byId.has(l.conceptId))) return [];
  const suggestions = suggestPurchaseRetentions(concepts, doc, uvtCents);
  const result: PurchaseRetentionInput[] = [];
  for (const kind of PURCHASE_RETENTION_KINDS) {
    const amountCents = kind === "retefuente" ? totals.retefuenteCents :
      kind === "reteiva" ? totals.reteIvaCents : totals.reteIcaCents;
    if (!amountCents) continue;
    const group = lines.filter(l => l.kind === kind && l.amountCents > 0);
    const valid = group.every(l => {
      if (l.baseCents !== retentionConceptBaseCents(l, doc)) return false;
      if (!l.conceptId) return l.rateBps === null && l.name === null && l.base === baseForKind(kind);
      const c = byId.get(l.conceptId)!;
      return c.kind === l.kind && c.base === l.base && c.name === l.name && c.rateBps === l.rateBps;
    });
    if (valid && group.reduce((sum, l) => sum + l.amountCents, 0) === amountCents) {
      result.push(...group);
      continue;
    }
    // Revisar factura envía la sugerencia original y el total editado
    // por separado. Sólo un concepto original permite atribuir el ajuste.
    const original = group[0];
    if (invoice && valid && group.length === 1 && original?.conceptId && original.rateBps !== null &&
        original.amountCents === retentionAmountForRate(original.rateBps, original.baseCents)) {
      result.push({ ...original, amountCents });
      continue;
    }
    // Si la factura sumaba varios conceptos, editar el total no indica
    // cuál sobrevivió, ni siquiera si ahora coincide con uno de ellos.
    const ambiguous = invoice && valid && group.length > 1;
    const suggested = suggestions.find(l => l.kind === kind && l.amountCents === amountCents);
    // Una sugerencia por tipo no prueba que el concepto sea único. Contar
    // también los manuales y comparar importes redondeados, no tarifas.
    if (!ambiguous && suggested && group.every(l => !l.conceptId || l.conceptId === suggested.conceptId)) {
      const matches = computeRetentions(
        concepts.filter(c => c.active && c.kind === kind),
        { subtotalCents: doc.baseCents, taxCents: doc.ivaCents }, uvtCents,
      ).lines.filter(l => l.amountCents === amountCents);
      if (matches.length === 1 && matches[0]!.conceptId === suggested.conceptId) {
        result.push(suggested);
        continue;
      }
    }
    const base = baseForKind(kind);
    result.push({
      kind, amountCents, base, baseCents: retentionConceptBaseCents({ base }, doc),
      name: null, rateBps: null, conceptId: null,
    });
  }
  return result;
}

/** No interpretar una foto parcial como si explicara el documento entero. */
export function matchesPurchaseRetentions(
  header: PurchaseRetentionTotals, lines: readonly { kind: string; amountCents: number }[],
) {
  if (!lines.every((l) => isPurchaseRetentionKind(l.kind) && Number.isSafeInteger(l.amountCents) && l.amountCents > 0)) return false;
  const sum = purchaseRetentionTotals(lines);
  return sum.retefuenteCents === header.retefuenteCents && sum.reteIvaCents === header.reteIvaCents &&
    sum.reteIcaCents === header.reteIcaCents;
}

/** Suma por tipo de las retenciones de la factura (las tres columnas de la compra). */
export function purchaseRetentionTotals(lines: readonly { kind: string; amountCents: number }[]): PurchaseRetentionTotals {
  const out: PurchaseRetentionTotals = { retefuenteCents: 0, reteIvaCents: 0, reteIcaCents: 0 };
  for (const l of lines) {
    const amount = Number.isFinite(l.amountCents) && l.amountCents > 0 ? Math.round(l.amountCents) : 0;
    if (l.kind === "reteiva") out.reteIvaCents += amount;
    else if (l.kind === "reteica") out.reteIcaCents += amount;
    else out.retefuenteCents += amount;
  }
  return out;
}

export function retentionTotalCents(r: PurchaseRetentionTotals): number {
  return r.retefuenteCents + r.reteIvaCents + r.reteIcaCents;
}

export type PurchaseRetentionError = "retention_exceeds_base" | "retention_exceeds_total";

/**
 * Reglas de las retenciones de una factura de compra:
 *  · retefuente y reteICA, cada una ≤ la base neta; reteIVA ≤ el IVA;
 *  · entre todas, no más que el total de la factura (base + IVA + consumo):
 *    la cuenta por pagar nunca queda negativa.
 * Montos negativos o no enteros ya los rechaza el esquema del API.
 */
export function purchaseRetentionError(r: PurchaseRetentionTotals, doc: RetentionDoc): PurchaseRetentionError | null {
  if (r.retefuenteCents > doc.baseCents || r.reteIcaCents > doc.baseCents || r.reteIvaCents > doc.ivaCents) {
    return "retention_exceeds_base";
  }
  if (retentionTotalCents(r) > doc.baseCents + doc.ivaCents + doc.incCents) return "retention_exceeds_total";
  return null;
}

/**
 * Total a pagar de la factura: base + IVA + consumo − retenciones (el
 * descuento ya está dentro de la base). El mismo de la revisión con IA.
 */
export function purchasePayableCents(doc: RetentionDoc, r: PurchaseRetentionTotals): number {
  return doc.baseCents + doc.ivaCents + doc.incCents - retentionTotalCents(r);
}
