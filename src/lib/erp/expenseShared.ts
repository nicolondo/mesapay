// Validaciones compartidas de gastos (ERP B2) — las usan las rutas de
// /api/operator/expenses (un route.ts no puede exportar helpers) y el cron
// de recurrentes. El cálculo de impuestos es PURO (expenseTax.ts); acá se
// resuelve contra la BD lo que el cliente no puede decidir: los conceptos
// de retención del comercio (tarifa, cuenta), si el IVA es descontable y
// que la cuenta de cada retención exista en el plan.
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";

/** El cliente global o el de una transacción. */
type DbClient = Prisma.TransactionClient | typeof db;
import { resolvePostableCode } from "./chart";
import { ENGINE } from "./engineCodes";
import {
  EXPENSE_DOCUMENT_TYPES,
  EXPENSE_INPUT_MAX_CENTS,
  EXPENSE_MAX_CENTS,
  expenseAmounts,
  expenseTaxError,
  retentionAmountCents,
  retentionBaseCents,
  type ExpenseAmounts,
  type ExpenseTaxError,
} from "./expenseTax";
import { computeRetentions, conceptRateBps, conceptRatePpm, rateColumns } from "./retencionesCore";
import { loadAccountIndex, type AccountIndexEntry } from "./ledger";
import { POSSIBLE_DUPLICATE_MODES } from "./documentNumber";
import type { DiscountInput } from "./purchaseDiscount";
import {
  EXPENSE_LINES_INCLUDE,
  EXPENSE_MAX_LINES,
  effectiveExpenseLines,
  expenseLinesError,
  headerIvaPct,
  mainLineIndex,
  resolveExpenseLines,
  storedLineDiscount,
  type ExpenseHeaderForLines,
  type ExpenseLineInput,
  type ExpenseLinesError,
  type ResolvedExpenseLine,
} from "./expenseLines";

/** Un monto que se lee para luego decir, si pasa del tope, `amount_too_large` (ver EXPENSE_INPUT_MAX_CENTS). */
const amount = z.number().int().min(0).max(EXPENSE_INPUT_MAX_CENTS);

/** Una retención del formulario: del concepto del comercio, o una ya guardada cuyo concepto se borró. */
export const expenseRetentionInputSchema = z
  .object({
    conceptId: z.string().min(1).nullable().optional(),
    /** Id de una `ExpenseRetention` del MISMO gasto (concepto ya borrado). */
    sourceId: z.string().min(1).nullable().optional(),
    // Una retención mayor que su base se rechaza con su motivo (`retention_exceeds_base`).
    amountCents: amount,
  })
  .refine((r) => Boolean(r.conceptId) !== Boolean(r.sourceId));

export type ExpenseRetentionInput = z.infer<typeof expenseRetentionInputSchema>;

const accountCodeSchema = z.string().trim().min(4).max(10);

/** Un ítem del gasto (ver expenseLines.ts). El servidor recalcula todo. */
export const expenseLineInputSchema = z.object({
  description: z.string().trim().max(300).nullable().optional(),
  /** Cuenta del PUC del comercio. null = la que se deduce de la categoría. */
  accountCode: accountCodeSchema.nullable().optional(),
  costCenterId: z.string().min(1).max(64).nullable().optional(),
  subtotalCents: amount.min(1),
  discountPct: z.number().int().min(0).max(100).nullable().optional(),
  discountCents: amount.nullable().optional(),
  ivaPct: z.number().int().min(0).max(100).optional(),
  /** IVA impreso de la línea: manda sobre la tarifa. null = calcular. */
  ivaCents: amount.nullable().optional(),
  incCents: amount.optional(),
});

export const expenseBodySchema = z.object({
  category: z.string().trim().min(1).max(60),
  description: z.string().trim().max(300).nullable().optional(),
  /**
   * Gasto SIN impuestos (el formulario viejo): base = costo = total a pagar.
   * Con impuestos se manda `subtotalCents` y lo demás; si vienen los dos,
   * mandan los impuestos.
   */
  amountCents: amount.min(1).optional(),
  // ── Impuestos (ver expenseTax.ts) ──
  subtotalCents: amount.min(1).optional(),
  discountCents: amount.optional(),
  ivaPct: z.number().int().min(0).max(100).optional(),
  /** IVA impreso: manda sobre la tarifa. null = calcular por tarifa. */
  ivaCents: amount.nullable().optional(),
  incCents: amount.optional(),
  retentions: z.array(expenseRetentionInputSchema).max(10).optional(),
  // ── Documento soporte ──
  documentType: z.enum(EXPENSE_DOCUMENT_TYPES).optional(),
  documentNumber: z.string().trim().max(60).nullable().optional(),
  documentDate: z.string().datetime().nullable().optional(),
  /** Sólo archivos subidos por /api/operator/expenses/attachments. */
  attachmentUrl: z
    .string()
    .regex(/^\/uploads\/gasto-[a-f0-9]{16}\.(pdf|jpg|png|webp)$/)
    .nullable()
    .optional(),
  /**
   * Ítems del gasto (como las líneas de una orden de compra). Si vienen,
   * mandan sobre los montos de cabecera de arriba (`subtotalCents`,
   * `ivaPct`…, que siguen valiendo para UNA línea) y la cuenta y el centro
   * de la cabecera salen de la línea principal.
   */
  lines: z.array(expenseLineInputSchema).min(1).max(EXPENSE_MAX_LINES).optional(),
  /** Descuento de PIE: % entero (manda) o valor fijo; se prorratea entre las líneas. */
  footerDiscountPct: z.number().int().min(0).max(100).nullable().optional(),
  footerDiscountCents: amount.nullable().optional(),
  date: z.string().datetime(),
  supplierId: z.string().min(1).nullable().optional(),
  costCenterId: z.string().min(1).nullable().optional(),
  recurring: z.boolean().optional(),
  recurringDay: z.number().int().min(1).max(28).nullable().optional(),
  /** Cuenta del PUC a la que se carga el gasto. null = derivar de la categoría. */
  accountCode: accountCodeSchema.nullable().optional(),
  /** Vencimiento, si queda debiéndose. */
  dueAt: z.string().datetime().nullable().optional(),
  /**
   * Pago de contado: la cuenta de donde sale la plata. Si viene, se crea el
   * abono por el TOTAL A PAGAR en la misma transacción y el gasto queda
   * saldado en un solo paso.
   */
  payFromAccountCode: z.string().trim().min(4).max(10).nullable().optional(),
  /**
   * Gasto sin número de documento parecido a otro del mismo proveedor (mismo
   * día y total): "check" pide la advertencia (409 `possible_duplicate`),
   * "allow" = el operador la vio y guarda igual. Ausente = no se revisa. El
   * documento repetido CON número se bloquea siempre (`duplicate_document`).
   */
  possibleDuplicate: z.enum(POSSIBLE_DUPLICATE_MODES).optional(),
});

export type ExpenseBody = z.infer<typeof expenseBodySchema>;

/** ¿El cuerpo trae algún campo de impuestos? (PATCH: si no, los montos no se tocan). */
export function bodyTouchesAmounts(b: Partial<ExpenseBody>): boolean {
  return (
    b.amountCents !== undefined ||
    b.subtotalCents !== undefined ||
    b.discountCents !== undefined ||
    b.ivaPct !== undefined ||
    b.ivaCents !== undefined ||
    b.incCents !== undefined ||
    b.retentions !== undefined ||
    b.lines !== undefined ||
    b.footerDiscountPct !== undefined ||
    b.footerDiscountCents !== undefined
  );
}

/** ¿El cuerpo trae cuenta o centro de costos de CABECERA (formato de una línea)? */
export function bodyTouchesHeaderLine(b: Partial<ExpenseBody>): boolean {
  return b.accountCode !== undefined || b.costCenterId !== undefined;
}

/** recurring ⇔ recurringDay van juntos. */
export function recurrenceError(b: {
  recurring: boolean;
  recurringDay?: number | null;
}): string | null {
  if (b.recurring && b.recurringDay == null) return "recurring_day_required";
  if (!b.recurring && b.recurringDay != null) return "recurring_day_forbidden";
  return null;
}

export function dateInRange(date: Date): boolean {
  const y = date.getUTCFullYear();
  return !Number.isNaN(y) && y >= 2020 && y <= 2100;
}

export async function supplierOwned(
  supplierId: string | null | undefined,
  restaurantId: string,
): Promise<boolean> {
  if (!supplierId) return true;
  const s = await db.supplier.findUnique({
    where: { id: supplierId },
    select: { restaurantId: true },
  });
  return s?.restaurantId === restaurantId;
}

// ── Impuestos: del formulario a lo que se guarda ──────────────────────────

/**
 * Fila de `ExpenseRetention` lista para crear (sin expenseId). La tarifa va
 * como en la BD: `rateBps` entero (redondeado) y `ratePpm` exacto; la
 * efectiva sale de `conceptRateBps`.
 */
export type ExpenseRetentionRow = {
  conceptId: string | null;
  kind: string;
  name: string;
  rateBps: number;
  /** Exacta en ppm; null/ausente = la de `rateBps` (fotos anteriores). */
  ratePpm?: number | null;
  base: string;
  accountCode: string;
  baseCents: number;
  amountCents: number;
};

/** Una retención guardada (para conservar la foto de un concepto ya borrado). */
export type StoredRetention = ExpenseRetentionRow & { id: string };

/** Lo que se le pasa al cálculo: ítems y retenciones del formulario (o del gasto, en un PATCH parcial). */
export type ExpenseTaxPayload = {
  lines: readonly ExpenseLineInput[];
  /** Descuento de pie (prorrateado entre los ítems). */
  footerDiscount: DiscountInput;
  retentions: readonly ExpenseRetentionInput[];
};

/** Campos de montos que se escriben en `Expense`. */
export type ExpenseAmountFields = {
  amountCents: number;
  /** Descuento de pie tal como se digitó (% entero) y su valor resuelto. */
  footerDiscountPct?: number | null;
  footerDiscountCents?: number;
  baseCents: number;
  discountCents: number;
  ivaPct: number;
  ivaCents: number;
  ivaDeductible: boolean;
  incCents: number;
  retefuenteCents: number;
  reteIvaCents: number;
  reteIcaCents: number;
  payableCents: number;
};

export function amountFieldsOf(a: ExpenseAmounts, ivaDeductible: boolean): ExpenseAmountFields {
  return {
    amountCents: a.costCents,
    baseCents: a.baseCents,
    discountCents: a.discountCents,
    ivaPct: a.ivaPct,
    ivaCents: a.ivaCents,
    ivaDeductible,
    incCents: a.incCents,
    retefuenteCents: a.retefuenteCents,
    reteIvaCents: a.reteIvaCents,
    reteIcaCents: a.reteIcaCents,
    payableCents: a.payableCents,
  };
}

const ENGINE_RETENTION_CODE: Record<string, string> = {
  retefuente: ENGINE.RETEFUENTE,
  reteiva: ENGINE.RETEIVA,
  reteica: ENGINE.RETEICA,
};

/**
 * Cuenta que se acredita por una retención: la del concepto si existe en el
 * plan del comercio (o tiene auxiliares imputables); si no, la del motor
 * para ese tipo (2365/2367/2368, las mismas de las compras). Sin esto, un
 * concepto con una cuenta que el plan no tiene dejaría el asiento «Gastos
 * del día» entero sin generar (el motor omite el asiento cuya cuenta no
 * encuentra).
 */
export function retentionAccountFor(
  index: ReadonlyMap<string, AccountIndexEntry>,
  kind: string,
  conceptCode: string,
): string {
  if (conceptCode && resolvePostableCode(index, conceptCode)) return conceptCode;
  return ENGINE_RETENTION_CODE[kind] ?? ENGINE.RETEFUENTE;
}

export type ResolvedExpenseTaxes =
  | {
      ok: true;
      fields: ExpenseAmountFields;
      retentions: ExpenseRetentionRow[];
      amounts: ExpenseAmounts;
      /** Ítems resueltos, en orden (se guardan en `ExpenseLine`). */
      lines: ResolvedExpenseLine[];
      /** Cuenta y centro de la cabecera: los de la línea principal. */
      header: { accountCode: string | null; costCenterId: string | null };
    }
  | { ok: false; error: ExpenseTaxError | ExpenseLinesError | "retention_not_found" };

/**
 * Del formulario a lo que se guarda: resuelve cada retención contra SU
 * concepto (tarifa, nombre y cuenta los pone el servidor; del cliente sólo
 * se toma el monto, que el operador puede ajustar), calcula los totales con
 * el motor puro y aplica las reglas (`expenseTaxError`).
 */
export async function resolveExpenseTaxes(args: {
  restaurantId: string;
  payload: ExpenseTaxPayload;
  ivaDeductible: boolean;
  hasSupplier: boolean;
  /** Retenciones guardadas del gasto (PATCH): para las de un concepto borrado. */
  existing?: readonly StoredRetention[];
  /**
   * Dentro de una transacción: su conexión y el índice del plan ya cargado
   * (no se pide otra conexión del pool mientras se sostienen candados).
   */
  client?: DbClient;
  accountIndex?: ReadonlyMap<string, AccountIndexEntry>;
}): Promise<ResolvedExpenseTaxes> {
  const { restaurantId, payload } = args;
  // Antes de prorratear, incluso si llegan 50 enteros seguros cuyo total no lo es.
  if (payload.lines.some((l) => l.subtotalCents > EXPENSE_MAX_CENTS)) {
    return { ok: false, error: "amount_too_large" };
  }
  const client = args.client ?? db;
  const inputs = payload.retentions.filter((r) => r.amountCents > 0);
  const conceptIds = [...new Set(inputs.map((r) => r.conceptId).filter((id): id is string => Boolean(id)))];
  const concepts = conceptIds.length
    ? await client.retentionConcept.findMany({ where: { restaurantId, id: { in: conceptIds } } })
    : [];
  const index = !inputs.length
    ? new Map<string, AccountIndexEntry>()
    : (args.accountIndex ?? (await loadAccountIndex(restaurantId)));
  const conceptById = new Map(concepts.map((c) => [c.id, c]));
  const existingById = new Map((args.existing ?? []).map((r) => [r.id, r]));

  // Los ítems primero: el documento es su suma (expenseLines.ts).
  const resolved = resolveExpenseLines(payload.lines, payload.footerDiscount, args.ivaDeductible);
  const linesError = expenseLinesError(resolved);
  if (linesError) return { ok: false, error: linesError };
  const t = resolved.totals;
  const doc = {
    subtotalCents: t.subtotalCents,
    discountCents: t.discountCents,
    ivaPct: headerIvaPct(resolved.lines),
    // El IVA del documento es la suma del de sus líneas (cada una ya redondeada).
    ivaCents: t.ivaCents,
    incCents: t.incCents,
  };

  // Montos sin retenciones primero: la base de cada retención depende de
  // la base y el IVA del gasto.
  const pre = expenseAmounts({ ...doc, ivaDeductible: args.ivaDeductible, retentions: [] });
  const rows: ExpenseRetentionRow[] = [];
  for (const r of inputs) {
    if (r.conceptId) {
      const c = conceptById.get(r.conceptId);
      if (!c) return { ok: false, error: "retention_not_found" };
      rows.push({
        conceptId: c.id,
        kind: c.kind,
        name: c.name,
        ...rateColumns(conceptRatePpm(c)),
        base: c.base,
        accountCode: retentionAccountFor(index, c.kind, c.accountCode),
        baseCents: retentionBaseCents(c, pre),
        amountCents: r.amountCents,
      });
    } else {
      const prev = r.sourceId ? existingById.get(r.sourceId) : undefined;
      if (!prev) return { ok: false, error: "retention_not_found" };
      rows.push({
        conceptId: null,
        kind: prev.kind,
        name: prev.name,
        rateBps: prev.rateBps,
        ratePpm: prev.ratePpm ?? null,
        base: prev.base,
        accountCode: retentionAccountFor(index, prev.kind, prev.accountCode),
        baseCents: retentionBaseCents(prev, pre),
        amountCents: r.amountCents,
      });
    }
  }
  const amounts = expenseAmounts({ ...doc, ivaDeductible: args.ivaDeductible, retentions: rows });
  const error = expenseTaxError(amounts, { hasSupplier: args.hasSupplier, retentions: rows });
  if (error) return { ok: false, error };
  const main = resolved.lines[mainLineIndex(resolved.lines)]!;
  return {
    ok: true,
    fields: {
      ...amountFieldsOf(amounts, args.ivaDeductible),
      footerDiscountPct: resolved.footerDiscountPct,
      footerDiscountCents: t.footerDiscountCents,
    },
    retentions: rows,
    amounts,
    lines: resolved.lines,
    header: { accountCode: main.accountCode, costCenterId: main.costCenterId },
  };
}

/** Filas de `ExpenseLine` listas para crear (con el gasto y el comercio). */
export function expenseLineRows(lines: readonly ResolvedExpenseLine[], expenseId: string, restaurantId: string) {
  return lines.map((l) => ({
    expenseId,
    restaurantId,
    position: l.position,
    description: l.description,
    accountCode: l.accountCode,
    costCenterId: l.costCenterId,
    subtotalCents: l.subtotalCents,
    discountPct: l.discountPct,
    discountCents: l.discountCents,
    orderDiscountCents: l.orderDiscountCents,
    baseCents: l.baseCents,
    ivaPct: l.ivaPct,
    ivaCents: l.ivaCents,
    incCents: l.incCents,
    costCents: l.costCents,
  }));
}

/** Tipos de cuenta que puede llevar un ítem de gasto (los que ofrece el formulario). */
const EXPENSE_ACCOUNT_TYPES = new Set(["gasto", "costo"]);

/**
 * Cuentas y centros de costos de los ítems: TODOS del comercio. Una cuenta
 * NUEVA debe estar en su plan, activa, ser de gasto o costo, e imputable o
 * con auxiliares imputables que el motor pueda usar (una inventada, de caja
 * o agrupadora vacía dejaría el asiento sin generar o en un lugar
 * absurdo). Las que el gasto YA tenía se aceptan aunque luego se hayan
 * desactivado, para poder editar otra cosa de un gasto viejo.
 */
export async function expenseLineRefsError(
  restaurantId: string,
  lines: readonly { accountCode: string | null; costCenterId: string | null }[],
  allowedCodes: ReadonlySet<string> = new Set(),
  /** Dentro de una transacción: su conexión y el índice del plan ya cargado. */
  opts: { client?: DbClient; accountIndex?: ReadonlyMap<string, AccountIndexEntry> } = {},
): Promise<"line_account_not_found" | "invalid" | null> {
  const client = opts.client ?? db;
  const codes = [...new Set(lines.map((l) => l.accountCode).filter((c): c is string => Boolean(c) && !allowedCodes.has(c!)))];
  const centers = [...new Set(lines.map((l) => l.costCenterId).filter((c): c is string => Boolean(c)))];
  if (codes.length > 0) {
    const index = opts.accountIndex ?? (await loadAccountIndex(restaurantId));
    const rows = await client.ledgerAccount.findMany({
      where: { restaurantId, code: { in: codes } },
      select: { code: true, type: true, active: true },
    });
    const byCode = new Map(rows.map((r) => [r.code, r]));
    const usable = (code: string) => {
      const a = byCode.get(code);
      return Boolean(a && a.active && EXPENSE_ACCOUNT_TYPES.has(a.type) && resolvePostableCode(index, code));
    };
    if (codes.some((c) => !usable(c))) return "line_account_not_found";
  }
  if (centers.length > 0) {
    const owned = await client.costCenter.count({ where: { restaurantId, id: { in: centers } } });
    if (owned !== centers.length) return "invalid";
  }
  return null;
}

/** Descuento de pie del cuerpo (el % manda). */
export function footerDiscountFromBody(b: Partial<ExpenseBody>): DiscountInput {
  return { pct: b.footerDiscountPct ?? null, cents: b.footerDiscountCents ?? null };
}

/**
 * Del cuerpo de la API al payload del cálculo (null si no trae monto). Con
 * `lines` manda la lista de ítems; el formato de antes (montos de cabecera)
 * es UN ítem con la cuenta y el centro de la cabecera.
 */
export function taxPayloadFromBody(b: Partial<ExpenseBody>): ExpenseTaxPayload | null {
  if (b.lines !== undefined) {
    return { lines: b.lines, footerDiscount: footerDiscountFromBody(b), retentions: b.retentions ?? [] };
  }
  const header = { accountCode: b.accountCode ?? null, costCenterId: b.costCenterId ?? null };
  if (b.subtotalCents !== undefined) {
    return {
      lines: [{
        ...header,
        subtotalCents: b.subtotalCents,
        discountCents: b.discountCents ?? 0,
        ivaPct: b.ivaPct ?? 0,
        ivaCents: b.ivaCents ?? null,
        incCents: b.incCents ?? 0,
      }],
      footerDiscount: footerDiscountFromBody(b),
      retentions: b.retentions ?? [],
    };
  }
  if (b.amountCents !== undefined) {
    // Formulario sin impuestos: el valor es base, costo y total a pagar.
    return { lines: [{ ...header, subtotalCents: b.amountCents }], footerDiscount: footerDiscountFromBody(b), retentions: [] };
  }
  return null;
}

/** Los ítems que VALEN de un gasto guardado, como si los mandara el formulario. */
export function storedLineInputs(e: ExpenseHeaderForLines): ExpenseLineInput[] {
  return effectiveExpenseLines(e).map((l) => {
    const d = storedLineDiscount(l);
    return {
      description: l.description,
      accountCode: l.accountCode,
      costCenterId: l.costCenterId,
      subtotalCents: l.subtotalCents,
      discountPct: d.pct ?? null,
      discountCents: d.cents ?? null,
      ivaPct: l.ivaPct,
      // El IVA guardado ya es el documental (impreso o por tarifa).
      ivaCents: l.ivaCents,
      incCents: l.incCents,
    };
  });
}

// ── Copias de plantillas recurrentes ──────────────────────────────────────

/** Lo que el cron necesita de una plantilla para copiar sus impuestos. */
export type TemplateTaxSource = {
  baseCents: number;
  discountCents: number;
  ivaPct: number;
  ivaCents: number;
  ivaDeductible: boolean;
  incCents: number;
  amountCents: number;
  payableCents: number;
  retentions: readonly (StoredRetention & {
    concept: {
      id: string;
      kind: string;
      name: string;
      rateBps: number;
      ratePpm?: number | null;
      base: string;
      thresholdUvt: number;
      accountCode: string;
      active: boolean;
    } | null;
  })[];
};

/**
 * Impuestos de la COPIA de una plantilla: mismos montos (base, IVA, INC,
 * descuento), con las retenciones RECALCULADAS con el umbral UVT del año de
 * la copia y la tarifa vigente de su concepto (si el concepto se desactivó,
 * el comercio dejó de practicarla: la copia no la lleva). Una línea cuyo
 * concepto se borró conserva su tarifa guardada, sin umbral. Pura.
 */
export function templateCopyTaxes(
  t: TemplateTaxSource,
  uvtCents: number,
): { fields: ExpenseAmountFields; retentions: ExpenseRetentionRow[] } {
  // Los ítems de la copia son los de la plantilla tal cual (mismos montos):
  // ver `templateCopyLines`. Acá sólo se recalculan las retenciones.
  // Plantilla anterior a los impuestos: valor plano.
  if (!(t.baseCents > 0)) {
    const plain = expenseAmounts({ subtotalCents: t.amountCents, ivaDeductible: t.ivaDeductible });
    return { fields: amountFieldsOf(plain, t.ivaDeductible), retentions: [] };
  }
  const payload = {
    subtotalCents: t.baseCents + t.discountCents,
    discountCents: t.discountCents,
    ivaPct: t.ivaPct,
    // El IVA guardado ya es el documental (impreso o por tarifa): se copia tal cual.
    ivaCents: t.ivaCents,
    ivaDeductible: t.ivaDeductible,
    incCents: t.incCents,
  };
  const pre = expenseAmounts({ ...payload, retentions: [] });
  const rows: ExpenseRetentionRow[] = [];
  for (const line of t.retentions) {
    const c = line.concept;
    if (c) {
      if (!c.active) continue;
      const res = computeRetentions(
        [{ ...c, rateBps: conceptRateBps(c) }],
        { subtotalCents: pre.baseCents, taxCents: pre.ivaCents },
        uvtCents,
        "expense",
      );
      const amount = res.lines[0]?.amountCents ?? 0;
      if (amount <= 0) continue;
      rows.push({
        conceptId: c.id,
        kind: c.kind,
        name: c.name,
        ...rateColumns(conceptRatePpm(c)),
        base: c.base,
        accountCode: line.accountCode,
        baseCents: retentionBaseCents(c, pre),
        amountCents: amount,
      });
    } else {
      const baseCents = retentionBaseCents(line, pre);
      const amount = retentionAmountCents(conceptRateBps(line), baseCents);
      if (amount <= 0) continue;
      rows.push({
        conceptId: null,
        kind: line.kind,
        name: line.name,
        rateBps: line.rateBps,
        ratePpm: line.ratePpm ?? null,
        base: line.base,
        accountCode: line.accountCode,
        baseCents,
        amountCents: amount,
      });
    }
  }
  const amounts = expenseAmounts({ ...payload, retentions: rows });
  // Datos raros (retenciones ≥ total): la copia sale sin retenciones antes
  // que con un total a pagar en cero o negativo.
  if (amounts.payableCents < 1) {
    return { fields: amountFieldsOf(pre, t.ivaDeductible), retentions: [] };
  }
  return { fields: amountFieldsOf(amounts, t.ivaDeductible), retentions: rows };
}

/**
 * Ítems de la COPIA de una plantilla: los de la plantilla tal cual (cuenta,
 * centro, valores e impuestos; el IVA guardado ya es el documental), en su
 * orden. Una plantilla sin filas (anterior a los ítems) da UNA línea con su
 * cabecera. Σ líneas = los montos de cabecera que pone `templateCopyTaxes`.
 */
export function templateCopyLines(t: ExpenseHeaderForLines & { ivaDeductible: boolean }): ResolvedExpenseLine[] {
  return effectiveExpenseLines(t).map((l, i) => {
    const deductible = l.ivaCents - l.nonDeductibleIvaCents;
    return {
      position: i,
      description: l.description,
      accountCode: l.accountCode,
      costCenterId: l.costCenterId,
      subtotalCents: l.subtotalCents,
      discountPct: l.discountPct,
      discountCents: l.discountCents,
      orderDiscountCents: l.orderDiscountCents,
      baseCents: l.baseCents,
      ivaPct: l.ivaPct,
      ivaCents: l.ivaCents,
      incCents: l.incCents,
      deductibleIvaCents: deductible,
      nonDeductibleIvaCents: l.nonDeductibleIvaCents,
      costCents: l.costCents,
    };
  });
}

/** Prisma include de un gasto con todo lo que muestra la pantalla. */
export const EXPENSE_INCLUDE = {
  supplier: { select: { id: true, name: true, taxId: true } },
  costCenter: { select: { id: true, name: true } },
  retentions: { orderBy: { createdAt: "asc" as const } },
  lines: EXPENSE_LINES_INCLUDE,
} as const;

/**
 * Un gasto para la pantalla: `lines` son las que VALEN (las filas o, en un
 * gasto sin filas, la cabecera como una línea marcada `implicit`).
 */
export function withEffectiveLines<T extends ExpenseHeaderForLines>(e: T): Omit<T, "lines"> & { lines: ReturnType<typeof effectiveExpenseLines> } {
  return { ...e, lines: effectiveExpenseLines(e) };
}
