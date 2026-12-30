// Los ítems del formulario de gasto — LÓGICA PURA (sin React). Lo que se
// escribe en cada ítem → lo que se manda al servidor y los totales en vivo,
// con el MISMO cálculo que hace el servidor al guardar (`@/lib/erp/expenseLines`).
//
// Con UN ítem el formulario es el de siempre (valor, cuenta y centro arriba;
// descuento, IVA e INC en «Impuestos y retenciones», que cuentan sólo si se
// abrió esa sección). Con varios, cada ítem trae su valor, impuesto,
// descuento, cuenta y centro, y el descuento de pie se prorratea.
import { LEGACY_EXPENSE_MAX_CENTS } from "@/lib/erp/largeAmounts";
import { centsToNumber } from "@/lib/erp/ledgerCents";
import { pesosToCents } from "@/lib/format";
import {
  parseDiscountInput,
  toPersistedDiscount,
  discountAmountCents,
  type DiscountInput,
} from "@/lib/erp/purchaseDiscount";
import { lineTaxCents } from "@/lib/erp/purchaseTax";
import {
  headerIvaPct,
  mainLineIndex,
  resolveExpenseLines,
  type ExpenseLineInput,
} from "@/lib/erp/expenseLines";
import { DEFAULT_INC_PCT } from "@/lib/erp/purchaseLineTax";

/** Un ítem tal como está en el formulario (montos en pesos, como MoneyInput). */
export type ItemDraft = {
  key: number;
  description: string;
  accountCode: string;
  costCenterId: string;
  /** Valor de lista (antes de descuento e impuestos), en pesos. */
  amountRaw: string;
  /** Descuento del ítem: % o valor en pesos según `discIsPct`. */
  discRaw: string;
  discIsPct: boolean;
  ivaPct: number;
  /** IVA impreso para el ítem (manda sobre la tarifa); "" = calcular. */
  ivaPrintedRaw: string;
  /** ¿Lleva impuesto al consumo? (el valor va en `incRaw`). */
  inc: boolean;
  /** Impuesto al consumo del ítem, en pesos. */
  incRaw: string;
};

/** Un ítem de la API (las líneas que valen de un gasto guardado). */
export type ExpenseLineDto = {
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
  implicit?: boolean;
};

/** "125000.5" (MoneyInput) → centavos; 0 si vacío o inválido. */
export function rawToCents(raw: string): number {
  const pesos = Number(raw.replace(",", "."));
  return raw.trim() !== "" && Number.isFinite(pesos) && pesos > 0 ? pesosToCents(pesos) : 0;
}

export const centsToRaw = (cents: number | null | undefined) => (cents != null && cents > 0 ? String(cents / 100) : "");

export function blankItem(key: number, over: Partial<ItemDraft> = {}): ItemDraft {
  return {
    key,
    description: "",
    accountCode: "",
    costCenterId: "",
    amountRaw: "",
    discRaw: "",
    discIsPct: false,
    ivaPct: 0,
    ivaPrintedRaw: "",
    inc: false,
    incRaw: "",
    ...over,
  };
}

/**
 * Un ítem guardado → borrador. Con UN ítem, el IVA guardado se carga en
 * «IVA del documento» si es > 0 (como siempre); con varios, sólo si no es
 * el de la tarifa (fue impreso).
 */
export function itemFromLine(l: ExpenseLineDto, key: number, single: boolean): ItemDraft {
  const printed = single ? l.ivaCents > 0 : l.ivaCents !== lineTaxCents(l.baseCents, l.ivaPct);
  // Con un ítem el descuento se escribe en pesos (el campo de siempre) y
  // absorbe un descuento de pie, si lo hubiera.
  const pct = !single && l.discountPct != null && l.discountPct > 0 ? l.discountPct : null;
  return blankItem(key, {
    description: l.description ?? "",
    accountCode: l.accountCode ?? "",
    costCenterId: l.costCenterId ?? "",
    amountRaw: centsToRaw(l.subtotalCents),
    discRaw: pct != null ? String(pct) : centsToRaw(l.discountCents + (single ? l.orderDiscountCents : 0)),
    discIsPct: pct != null,
    ivaPct: l.ivaPct,
    ivaPrintedRaw: printed ? centsToRaw(l.ivaCents) : "",
    inc: l.incCents > 0,
    incRaw: centsToRaw(l.incCents),
  });
}

/** El porcentaje fraccionario se guarda en centavos. En gastos grandes,
 * calcularlo desde los dígitos para no redondear dos veces cerca de 0,5. */
function expenseDiscount(base: number, raw: string, isPct: boolean) {
  const discount = parseDiscountInput(raw, isPct);
  if (base <= LEGACY_EXPENSE_MAX_CENTS || discount.pct == null || Number.isInteger(discount.pct)) {
    return toPersistedDiscount(base, discount);
  }
  const [whole, fraction] = raw.trim().split(/[.,]/);
  const divisor = BigInt("100" + "0".repeat(fraction.length));
  const product = BigInt(base) * BigInt(whole + fraction);
  const cents = centsToNumber((product + divisor / BigInt(2)) / divisor);
  return { pct: null, cents: cents || null };
}

/**
 * Del borrador al ítem que se manda. `taxed` = cuentan el descuento y los
 * impuestos del ítem (siempre con varios; con uno, sólo si se abrió
 * «Impuestos y retenciones»). Un % con decimales viaja como su valor (igual
 * que en compras), así el servidor llega al mismo número que se ve.
 */
export function itemLineInput(it: ItemDraft, taxed: boolean): ExpenseLineInput {
  const subtotalCents = rawToCents(it.amountRaw);
  const base: ExpenseLineInput = {
    description: it.description.trim() || null,
    accountCode: it.accountCode || null,
    costCenterId: it.costCenterId || null,
    subtotalCents,
  };
  if (!taxed) return base;
  const disc = expenseDiscount(subtotalCents, it.discRaw, it.discIsPct);
  return {
    ...base,
    discountPct: disc.pct,
    discountCents: disc.cents,
    ivaPct: it.ivaPct,
    ivaCents: it.ivaPrintedRaw.trim() === "" ? null : rawToCents(it.ivaPrintedRaw),
    incCents: it.inc ? rawToCents(it.incRaw) : 0,
  };
}

/** Descuento de pie del formulario, en la forma que se guarda (sobre lo que dejaron las líneas). */
export function footerDiscountInput(lines: readonly ExpenseLineInput[], raw: string, isPct: boolean): DiscountInput {
  const afterLines = lines.reduce(
    (s, l) => s + l.subtotalCents - discountAmountCents(l.subtotalCents, { pct: l.discountPct ?? null, cents: l.discountCents ?? null }),
    0,
  );
  return expenseDiscount(afterLines, raw, isPct);
}

/**
 * Lo que se calcula en vivo: los ítems resueltos y el documento (la forma de
 * `expenseAmounts`), igual que en el servidor.
 */
export function draftDocument(
  items: readonly ItemDraft[],
  opts: { taxMode: boolean; footerRaw: string; footerIsPct: boolean; ivaDeductible: boolean },
) {
  const multi = items.length > 1;
  const taxed = multi || opts.taxMode;
  const inputs = items.map((it) => itemLineInput(it, taxed));
  const footer = multi ? footerDiscountInput(inputs, opts.footerRaw, opts.footerIsPct) : { pct: null, cents: null };
  const resolved = resolveExpenseLines(inputs, footer, opts.ivaDeductible);
  const t = resolved.totals;
  return {
    multi,
    taxed,
    inputs,
    footer,
    resolved,
    main: items[mainLineIndex(resolved.lines)] ?? items[0]!,
    doc: {
      subtotalCents: t.subtotalCents,
      discountCents: t.discountCents,
      ivaPct: headerIvaPct(resolved.lines),
      ivaCents: t.ivaCents,
      ivaDeductible: opts.ivaDeductible,
      incCents: t.incCents,
    },
  };
}

/** Copia de un ítem (nuevo key), para «Duplicar». */
export function duplicateItem(items: readonly ItemDraft[], key: number, newKey: number): ItemDraft[] {
  const i = items.findIndex((x) => x.key === key);
  if (i < 0) return [...items];
  return [...items.slice(0, i + 1), { ...items[i]!, key: newKey }, ...items.slice(i + 1)];
}

/**
 * Quitar un ítem. Si queda UNO, vuelve el formulario simple: su descuento
 * pasa a valor en pesos (el de una línea se escribe en pesos) y absorbe la
 * parte del descuento de pie que le tocaba, para que el total no cambie.
 */
export function removeItem(
  items: readonly ItemDraft[],
  key: number,
  footerShareCents: (k: number) => number,
): { items: ItemDraft[]; collapsed: boolean } {
  if (items.length <= 1) return { items: [...items], collapsed: false };
  const rest = items.filter((x) => x.key !== key);
  if (rest.length !== 1) return { items: rest, collapsed: false };
  const only = rest[0]!;
  const subtotal = rawToCents(only.amountRaw);
  const own = discountAmountCents(subtotal, expenseDiscount(subtotal, only.discRaw, only.discIsPct));
  const total = own + footerShareCents(only.key);
  return {
    items: [{ ...only, discRaw: centsToRaw(total), discIsPct: false }],
    collapsed: true,
  };
}

/** ¿El ítem trae algo de impuestos o descuento? (para abrir la sección al volver a uno). */
export function itemHasTaxes(it: ItemDraft): boolean {
  return it.ivaPct > 0 || it.ivaPrintedRaw.trim() !== "" || (it.inc && rawToCents(it.incRaw) > 0) || rawToCents(it.discRaw) > 0;
}

/**
 * ¿Hay que activar «Impuestos y retenciones»? Con varios ítems, en cuanto
 * alguno lleva IVA, consumo o descuento: es un impuesto del gasto, así que
 * se sugieren las retenciones, el proveedor pasa a ser obligatorio y el
 * resumen muestra el total a pagar (como cuando se abre la sección a mano).
 * Con un ítem, la sección se activa como siempre (a mano o por el
 * documento / el NIT del proveedor).
 */
export function itemsEngageTaxes(items: readonly ItemDraft[]): boolean {
  return items.length > 1 && items.some(itemHasTaxes);
}

/** Impuesto al consumo sugerido al elegirlo (8 % de la base del ítem, como en compras). */
export function suggestedIncRaw(it: ItemDraft): string {
  const subtotal = rawToCents(it.amountRaw);
  const base = subtotal - discountAmountCents(subtotal, expenseDiscount(subtotal, it.discRaw, it.discIsPct));
  return centsToRaw(Math.round((base * DEFAULT_INC_PCT) / 100));
}
