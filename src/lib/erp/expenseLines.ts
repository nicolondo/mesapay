// Ítems de un GASTO — LÓGICA PURA, sin BD. La importan el formulario
// (totales en vivo) y el servidor (que recalcula todo antes de guardar, el
// motor contable y los reportes). Es la MISMA convención de las líneas de una
// orden de compra (purchaseDiscount.ts / purchaseTax.ts), no un modelo
// paralelo:
//
//  · cada línea: valor de lista, su descuento (% o valor) y su parte del
//    descuento de PIE, prorrateado exacto (`resolveOrderDiscounts`, resto
//    mayor) sobre lo que quedó después del de cada línea;
//  · base NETA = lista − descuentos; IVA de la línea = base × su tarifa (o el
//    impreso, que manda); INC = importe aparte, siempre costo;
//  · costo de la línea (lo que va a SU cuenta y al PYG) = base + INC + IVA no
//    descontable — cada línea lleva su propio IVA no descontable, en
//    proporción a su base (es el de su tarifa sobre su base);
//  · las RETENCIONES son del documento completo (un concepto, sobre Σ base o
//    Σ IVA), como en las compras: no se reparten por línea.
//
// Redondeo: cada línea redondea su IVA una sola vez y el documento es la
// suma de sus líneas, así que Σ líneas = total del documento al centavo por
// construcción (no hay un «IVA del documento» que repartir).
import { LEGACY_EXPENSE_MAX_CENTS } from "./largeAmounts";
import { resolveOrderDiscounts, type DiscountInput } from "./purchaseDiscount";
import { lineTaxCents } from "./purchaseTax";
import { EXPENSE_MAX_CENTS, expenseBaseCents } from "./expenseTax";

/** Máximo de ítems por gasto (un documento razonable; la API lo exige). */
export const EXPENSE_MAX_LINES = 50;

/** Un ítem tal como lo manda el formulario (o la API anterior, convertida). */
export type ExpenseLineInput = {
  description?: string | null;
  /** Cuenta del PUC. null = la que se deduce de la categoría del gasto. */
  accountCode?: string | null;
  costCenterId?: string | null;
  /** Valor de lista, ANTES de descuentos e impuestos. */
  subtotalCents: number;
  /** Descuento de la línea en % (manda sobre el valor). */
  discountPct?: number | null;
  /** Descuento de la línea como valor fijo en centavos. */
  discountCents?: number | null;
  /** Tarifa de IVA (0 = sin IVA: exento, excluido o no gravado). */
  ivaPct?: number | null;
  /** IVA impreso en el documento para esta línea: manda sobre la tarifa. */
  ivaCents?: number | null;
  /** Impuesto al consumo de la línea (importe). */
  incCents?: number | null;
};

/** Un ítem ya resuelto: lo que se guarda en `ExpenseLine`. */
export type ResolvedExpenseLine = {
  position: number;
  description: string | null;
  accountCode: string | null;
  costCenterId: string | null;
  subtotalCents: number;
  /** % entero digitado (informativo); null si fue un valor o un % con decimales. */
  discountPct: number | null;
  /** Descuento propio de la línea, en centavos. */
  discountCents: number;
  /** Parte del descuento de pie. */
  orderDiscountCents: number;
  baseCents: number;
  ivaPct: number;
  ivaCents: number;
  incCents: number;
  deductibleIvaCents: number;
  nonDeductibleIvaCents: number;
  /** base + INC + IVA no descontable: lo que va a su cuenta. */
  costCents: number;
};

/** Totales del documento (Σ líneas) en la forma de la cabecera de `Expense`. */
export type ExpenseLinesTotals = {
  subtotalCents: number;
  /** Descuento TOTAL: de las líneas + el de pie. */
  discountCents: number;
  lineDiscountCents: number;
  footerDiscountCents: number;
  baseCents: number;
  ivaCents: number;
  deductibleIvaCents: number;
  nonDeductibleIvaCents: number;
  incCents: number;
  costCents: number;
};

const nonNeg = (n: number | null | undefined) => (Number.isFinite(n) && (n as number) > 0 ? Math.round(n as number) : 0);

/** % entero del descuento si se digitó así; si no, null (se guarda su valor). */
function persistedPct(d: DiscountInput): number | null {
  return d.pct != null && d.pct > 0 && Number.isInteger(d.pct) ? Math.min(d.pct, 100) : null;
}

/**
 * Resuelve los ítems: descuento de cada línea, después el de pie prorrateado
 * sobre lo que quedó (igual que una OC), IVA e INC por línea y su costo.
 */
export function resolveExpenseLines(
  lines: readonly ExpenseLineInput[],
  footer: DiscountInput,
  ivaDeductible: boolean,
): { lines: ResolvedExpenseLine[]; totals: ExpenseLinesTotals; footerDiscountPct: number | null } {
  const discounts = lines.map((l): DiscountInput => ({ pct: l.discountPct ?? null, cents: l.discountCents ?? null }));
  const applied = resolveOrderDiscounts(
    lines.map((l, i) => ({ listCents: nonNeg(l.subtotalCents), discount: discounts[i]! })),
    footer,
    lines.reduce((sum, l) => sum + nonNeg(l.subtotalCents), 0) > LEGACY_EXPENSE_MAX_CENTS,
  );
  const resolved = lines.map((l, i): ResolvedExpenseLine => {
    const a = applied.lines[i]!;
    const baseCents = a.netCents;
    const ivaPct = nonNeg(l.ivaPct);
    const ivaCents = l.ivaCents != null ? nonNeg(l.ivaCents) : lineTaxCents(baseCents, ivaPct);
    const deductibleIvaCents = ivaDeductible ? ivaCents : 0;
    const nonDeductibleIvaCents = ivaCents - deductibleIvaCents;
    const incCents = nonNeg(l.incCents);
    return {
      position: i,
      description: l.description?.trim() || null,
      accountCode: l.accountCode || null,
      costCenterId: l.costCenterId || null,
      subtotalCents: a.listCents,
      discountPct: persistedPct(discounts[i]!),
      discountCents: a.lineDiscountCents,
      orderDiscountCents: a.orderDiscountCents,
      baseCents,
      ivaPct,
      ivaCents,
      incCents,
      deductibleIvaCents,
      nonDeductibleIvaCents,
      costCents: baseCents + incCents + nonDeductibleIvaCents,
    };
  });
  return { lines: resolved, totals: sumExpenseLines(resolved), footerDiscountPct: persistedPct(footer) };
}

/** Σ de los ítems (la cabecera del gasto). */
export function sumExpenseLines(
  lines: readonly Pick<
    ResolvedExpenseLine,
    "subtotalCents" | "discountCents" | "orderDiscountCents" | "baseCents" | "ivaCents" | "deductibleIvaCents" | "nonDeductibleIvaCents" | "incCents" | "costCents"
  >[],
): ExpenseLinesTotals {
  const t: ExpenseLinesTotals = {
    subtotalCents: 0,
    discountCents: 0,
    lineDiscountCents: 0,
    footerDiscountCents: 0,
    baseCents: 0,
    ivaCents: 0,
    deductibleIvaCents: 0,
    nonDeductibleIvaCents: 0,
    incCents: 0,
    costCents: 0,
  };
  for (const l of lines) {
    t.subtotalCents += l.subtotalCents;
    t.lineDiscountCents += l.discountCents;
    t.footerDiscountCents += l.orderDiscountCents;
    t.baseCents += l.baseCents;
    t.ivaCents += l.ivaCents;
    t.deductibleIvaCents += l.deductibleIvaCents;
    t.nonDeductibleIvaCents += l.nonDeductibleIvaCents;
    t.incCents += l.incCents;
    t.costCents += l.costCents;
  }
  t.discountCents = t.lineDiscountCents + t.footerDiscountCents;
  return t;
}

/**
 * Índice de la línea PRINCIPAL: la de mayor costo (empate: la primera). Su
 * cuenta y su centro quedan en la cabecera, que es lo que sigue leyendo la
 * versión anterior del código y la sugerencia de retefuente.
 */
export function mainLineIndex(lines: readonly { costCents: number }[]): number {
  let best = 0;
  lines.forEach((l, i) => {
    if (l.costCents > lines[best]!.costCents) best = i;
  });
  return best;
}

/**
 * Tarifa de IVA que se guarda en la cabecera (informativa): la de la línea
 * con más IVA; sin IVA, la de la línea principal. Con una sola línea es su
 * tarifa, como siempre.
 */
export function headerIvaPct(lines: readonly { ivaPct: number; ivaCents: number; costCents: number }[]): number {
  if (lines.length === 0) return 0;
  let best = -1;
  lines.forEach((l, i) => {
    if (l.ivaCents > 0 && (best < 0 || l.ivaCents > lines[best]!.ivaCents)) best = i;
  });
  return lines[best >= 0 ? best : mainLineIndex(lines)]!.ivaPct;
}

export type ExpenseLinesError = "lines_invalid" | "line_invalid" | "amount_too_large";

/**
 * Reglas de los ítems (las del documento siguen en `expenseTaxError`):
 * entre 1 y EXPENSE_MAX_LINES, cada uno con base > 0 (un ítem sin valor no
 * es un ítem) y ningún monto ni el total por encima del tope del documento.
 */
export function expenseLinesError(r: { lines: readonly ResolvedExpenseLine[]; totals: ExpenseLinesTotals }): ExpenseLinesError | null {
  if (r.lines.length < 1 || r.lines.length > EXPENSE_MAX_LINES) return "lines_invalid";
  for (const l of r.lines) {
    if (l.subtotalCents > EXPENSE_MAX_CENTS || l.ivaCents > EXPENSE_MAX_CENTS || l.incCents > EXPENSE_MAX_CENTS) return "amount_too_large";
    if (l.baseCents < 1) return "line_invalid";
    if (l.ivaPct > 100) return "line_invalid";
  }
  const t = r.totals;
  // La suma de los ítems tampoco puede pasar del tope.
  if (t.subtotalCents > EXPENSE_MAX_CENTS || t.costCents > EXPENSE_MAX_CENTS || t.baseCents + t.ivaCents + t.incCents > EXPENSE_MAX_CENTS) {
    return "amount_too_large";
  }
  return null;
}

/** El descuento de una línea guardada, como lo vuelve a mostrar el formulario. */
export function storedLineDiscount(l: { discountPct: number | null; discountCents: number }): DiscountInput {
  return l.discountPct != null && l.discountPct > 0 ? { pct: l.discountPct, cents: null } : { pct: null, cents: l.discountCents > 0 ? l.discountCents : null };
}

// ── Gastos guardados: las líneas que valen ────────────────────────────────

/** Lo que se lee de una fila de `ExpenseLine`. */
export type StoredExpenseLine = {
  id?: string;
  position: number;
  description: string | null;
  accountCode: string | null;
  costCenterId: string | null;
  costCenter?: { id: string; name: string } | null;
  subtotalCents: number;
  discountPct: number | null;
  discountCents: number;
  orderDiscountCents: number;
  baseCents: number;
  ivaPct: number;
  ivaCents: number;
  incCents: number;
  costCents: number;
};

/** Lo que hace falta de la cabecera para validar sus líneas o armar la implícita. */
export type ExpenseHeaderForLines = {
  amountCents: number;
  baseCents?: number | null;
  discountCents?: number | null;
  ivaPct?: number | null;
  ivaCents?: number | null;
  incCents?: number | null;
  accountCode?: string | null;
  costCenterId?: string | null;
  costCenter?: { id: string; name: string } | null;
  lines?: readonly StoredExpenseLine[] | null;
};

export type EffectiveExpenseLine = StoredExpenseLine & {
  /** IVA no descontable de la línea (lo que su costo lleva de IVA). */
  nonDeductibleIvaCents: number;
  /** true = no hay filas: es la cabecera leída como una línea. */
  implicit: boolean;
};

/** La cabecera como UNA línea (gastos sin filas de `ExpenseLine`). */
export function implicitExpenseLine(e: ExpenseHeaderForLines): EffectiveExpenseLine {
  const baseCents = expenseBaseCents(e);
  const discountCents = Math.max(0, e.discountCents ?? 0);
  const ivaCents = Math.max(0, e.ivaCents ?? 0);
  const incCents = Math.max(0, e.incCents ?? 0);
  return {
    position: 0,
    description: null,
    accountCode: e.accountCode ?? null,
    costCenterId: e.costCenterId ?? null,
    costCenter: e.costCenter ?? null,
    subtotalCents: baseCents + discountCents,
    discountPct: null,
    discountCents,
    orderDiscountCents: 0,
    baseCents,
    ivaPct: Math.max(0, e.ivaPct ?? 0),
    ivaCents,
    incCents,
    costCents: e.amountCents,
    nonDeductibleIvaCents: Math.min(ivaCents, Math.max(0, e.amountCents - baseCents - incCents)),
    implicit: true,
  };
}

/**
 * La cabecera que PRODUCEN unas líneas guardadas: lo mismo que escribe la API
 * al guardarlas (Σ importes, tarifa de `headerIvaPct`, cuenta y centro de la
 * línea principal). Ordenadas por posición.
 */
export function headerFromLines(lines: readonly StoredExpenseLine[]) {
  const sorted = [...lines].sort((a, b) => a.position - b.position);
  let cost = 0, base = 0, iva = 0, inc = 0, discount = 0;
  for (const l of sorted) {
    cost += l.costCents;
    base += l.baseCents;
    iva += l.ivaCents;
    inc += l.incCents;
    discount += l.discountCents + l.orderDiscountCents;
  }
  const main = sorted[mainLineIndex(sorted)];
  return {
    amountCents: cost,
    baseCents: base,
    discountCents: discount,
    ivaCents: iva,
    incCents: inc,
    ivaPct: headerIvaPct(sorted),
    accountCode: main?.accountCode ?? null,
    costCenterId: main?.costCenterId ?? null,
  };
}

/**
 * ¿Las filas de `ExpenseLine` describen ESTA cabecera? Valen sólo si la
 * cabecera es EXACTAMENTE la que ellas producen (`headerFromLines`): los
 * importes, la tarifa de IVA, la cuenta y el centro de costos — todo lo que
 * la versión anterior del código puede cambiar sin conocer los ítems. Si la
 * editó (durante el cambio de color o después de volver a ella) en
 * cualquiera de esos campos, las filas quedaron desfasadas y manda la
 * cabecera, leída como una línea: los libros cuadran siempre con lo que la
 * cabecera dice. Editar algo que no está en los ítems (descripción,
 * vencimiento, proveedor sin cambiar montos) no las invalida.
 *
 * No hace falta una columna de «sincronía»: la propia cabecera es la marca
 * (la API la escribe derivada de las líneas en la misma transacción), y la
 * versión anterior no puede cambiarla sin que esto lo note.
 */
export function storedLinesMatchHeader(e: ExpenseHeaderForLines, lines: readonly StoredExpenseLine[]): boolean {
  if (lines.length === 0) return false;
  const h = headerFromLines(lines);
  return (
    h.amountCents === e.amountCents &&
    h.baseCents === expenseBaseCents(e) &&
    h.discountCents === (e.discountCents ?? 0) &&
    h.ivaCents === (e.ivaCents ?? 0) &&
    h.incCents === (e.incCents ?? 0) &&
    h.ivaPct === (e.ivaPct ?? 0) &&
    h.accountCode === (e.accountCode ?? null) &&
    h.costCenterId === (e.costCenterId ?? null)
  );
}

/**
 * Las líneas que VALEN de un gasto guardado, en orden: sus filas si
 * describen la cabecera; si no hay filas (gasto creado por la versión
 * anterior durante un despliegue) o no cuadran, la cabecera como una línea.
 * Todos los lectores por cuenta, centro o tarifa (motor contable, impuestos,
 * lista, exportaciones, documento soporte) pasan por acá.
 */
export function effectiveExpenseLines(e: ExpenseHeaderForLines): EffectiveExpenseLine[] {
  const stored = [...(e.lines ?? [])].sort((a, b) => a.position - b.position);
  if (!storedLinesMatchHeader(e, stored)) return [implicitExpenseLine(e)];
  return stored.map((l) => ({
    ...l,
    nonDeductibleIvaCents: Math.min(l.ivaCents, Math.max(0, l.costCents - l.baseCents - l.incCents)),
    implicit: false,
  }));
}

/** IVA y base de un gasto agrupados por tarifa (Impuestos del período). */
export function expenseIvaByRate(lines: readonly Pick<StoredExpenseLine, "ivaPct" | "ivaCents" | "baseCents">[]): { pct: number; baseCents: number; ivaCents: number }[] {
  const byPct = new Map<number, { pct: number; baseCents: number; ivaCents: number }>();
  for (const l of lines) {
    if (l.ivaCents <= 0) continue;
    const cur = byPct.get(l.ivaPct) ?? { pct: l.ivaPct, baseCents: 0, ivaCents: 0 };
    cur.baseCents += l.baseCents;
    cur.ivaCents += l.ivaCents;
    byPct.set(l.ivaPct, cur);
  }
  return [...byPct.values()].sort((a, b) => a.pct - b.pct);
}

/** Prisma include de las líneas, en orden y con su centro de costos. */
export const EXPENSE_LINES_INCLUDE = {
  orderBy: { position: "asc" as const },
  include: { costCenter: { select: { id: true, name: true } } },
} as const;
