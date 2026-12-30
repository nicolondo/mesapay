/**
 * IMPUESTOS DETALLADOS — todos los impuestos del período POR DOCUMENTO Y
 * TERCERO (lógica pura). Portado de zenith
 * `reportes/impuestos-detallados/page.tsx` (estructura del informe
 * homónimo de Siigo / World Office):
 *
 *  · IVA / INC generado (ventas): una fila por factura con impuesto, con la
 *    tarifa que la factura congeló y el adquiriente si es nominativa. Las
 *    notas crédito aceptadas del período entran como documentos NEGATIVOS
 *    (una fila por tarifa), con su número NC…, su fecha fiscal, el tercero
 *    de la factura original y la referencia a esa factura.
 *  · IVA descontable (compras): una fila por compra recibida y tarifa.
 *  · Gastos (origen aparte): una fila por gasto con IVA (su tarifa) y otra
 *    si lleva INC, con enlace al gasto. Sólo su IVA DESCONTABLE suma al
 *    total de IVA descontable.
 *  · Retenciones practicadas y a favor: desde los ASIENTOS contra las
 *    cuentas de retención (2365/2367/2368 practicadas; 135515/17/18 a
 *    favor; más las cuentas de los conceptos de retención del comercio).
 *    El asiento manda: incluye también los comprobantes manuales sobre
 *    esas cuentas. Clasificación por naturaleza: pasivo → practicada
 *    (crédito − débito); resto → a favor (débito − crédito).
 */
import { taxRowDay, taxRowTime } from "@/lib/dates/exportDay";
import { formatVoucherNumber, isAnnulled } from "./generalLedger";
import {
  expenseIvaGroupsOf,
  purchaseLineTaxCents,
  type CreditNoteTaxInput,
  type ExpenseTaxInput,
  type PurchaseTaxInput,
  type SaleTaxInput,
} from "./taxesDocuments";
import {
  classifyTaxAccount,
  RETENTION_FAMILIES,
  type FamilyKey,
  type TaxAccount,
  type TaxLedgerLine,
} from "./taxesModel";

export type TaxDocRow = {
  key: string;
  dateIso: string;
  document: string;
  /** null = consumidor final / sin NIT. */
  nit: string | null;
  /** null = consumidor final (la vista pone la etiqueta traducida). */
  party: string | null;
  kind: "iva" | "inc";
  pct: number;
  baseCents: number;
  valorCents: number;
  /** Sólo notas crédito: número de la factura que ajusta (los montos van en negativo). */
  reference?: string | null;
  /** Sólo gastos: pantalla del gasto. */
  href?: string | null;
  /** Sólo gastos: parte del valor que NO es descontable (mayor valor del gasto). */
  nonDeductibleCents?: number;
};

/** Línea del libro con los datos del comprobante que el detalle muestra. */
export type RetentionLedgerLine = TaxLedgerLine & {
  id: string;
  entryId: string;
  /** ISO completo del asiento (la vista lo formatea en UTC). */
  dateIso: string;
  voucherNumber: number | null;
  source: string;
  status?: string | null;
  reversal?: { source: string | null; day: string | null };
  memo?: string | null;
  thirdPartyName?: string | null;
  thirdPartyTaxId?: string | null;
};

export type RetentionRow = {
  key: string;
  dateIso: string;
  /** `#000123`; null = sin numerar (mes abierto). */
  voucher: string | null;
  source: string;
  nit: string | null;
  party: string | null;
  accountCode: string;
  accountName: string;
  /** Nombre del concepto de retención que apunta a la cuenta, si hay. */
  conceptName: string | null;
  family: FamilyKey;
  valorCents: number;
  /** Asiento anulado por reversa: suma igual (la reversa lo netea), se rotula. */
  voided: boolean;
};

export type RetentionDetail = {
  practicadas: RetentionRow[];
  aFavor: RetentionRow[];
};

export type TaxesDetail = {
  sales: TaxDocRow[];
  purchases: TaxDocRow[];
  /** Origen «gastos»: IVA e INC de los gastos, uno por gasto e impuesto. */
  expenses: TaxDocRow[];
  practicadas: RetentionRow[];
  aFavor: RetentionRow[];
  stats: {
    ivaGeneradoCents: number;
    incGeneradoCents: number;
    ivaDescontableCents: number;
    retencionesPracticadasCents: number;
    retencionesAFavorCents: number;
  };
};

const byDateThenDoc = (a: { dateIso: string; document: string }, b: { dateIso: string; document: string }) =>
  a.dateIso.localeCompare(b.dateIso) || a.document.localeCompare(b.document);

/**
 * Facturas con impuesto: una fila por documento (tarifa congelada). Las
 * notas crédito, una fila NEGATIVA por nota y tarifa con impuesto.
 */
export function salesDetailRows(
  sales: readonly SaleTaxInput[],
  creditNotes: readonly CreditNoteTaxInput[] = [],
): TaxDocRow[] {
  const rows: TaxDocRow[] = [];
  for (const n of creditNotes) {
    for (const sl of n.slices) {
      if (sl.kind === "none" || sl.taxCents === 0) continue;
      rows.push({
        key: `${n.creditNoteId}:${sl.kind}:${sl.pct}`,
        dateIso: n.dateIso,
        document: n.document,
        nit: n.customer?.docNumber ?? null,
        party: n.customer?.name ?? null,
        kind: sl.kind,
        pct: sl.pct,
        baseCents: -sl.baseCents,
        valorCents: -sl.taxCents,
        reference: n.reference,
      });
    }
  }
  for (const s of sales) {
    if (s.taxKind === "none" || s.taxCents === 0) continue;
    rows.push({
      key: s.invoiceId,
      dateIso: s.dateIso,
      document: s.document,
      nit: s.customer?.docNumber ?? null,
      party: s.customer?.name ?? null,
      kind: s.taxKind,
      pct: s.taxPct,
      baseCents: s.baseCents,
      valorCents: s.taxCents,
    });
  }
  return rows.sort(byDateThenDoc);
}

/** Compras con IVA: una fila por documento y tarifa. */
export function purchaseDetailRows(purchases: readonly PurchaseTaxInput[]): TaxDocRow[] {
  const rows = new Map<string, TaxDocRow>();
  for (const p of purchases) {
    for (const l of p.lines) {
      const tax = l.taxCents ?? purchaseLineTaxCents(l.netCents, l.taxPct);
      if (tax === 0) continue;
      const key = `${p.purchaseId}:${l.taxPct}`;
      const prev = rows.get(key);
      if (prev) {
        prev.baseCents += l.netCents;
        prev.valorCents += tax;
      } else {
        rows.set(key, {
          key,
          dateIso: p.dateIso,
          document: p.document,
          nit: p.supplierTaxId,
          party: p.supplierName,
          kind: "iva",
          pct: l.taxPct,
          baseCents: l.netCents,
          valorCents: tax,
        });
      }
    }
  }
  return [...rows.values()].sort(byDateThenDoc);
}

/**
 * Gastos con impuestos: una fila por gasto y TARIFA de IVA (un gasto con
 * ítems al 19 % y al 5 % da dos, cada una con la base de sus ítems, como las
 * compras) y otra con su INC sobre la base de los ítems que lo llevan, con
 * el enlace al gasto. Un gasto de una tarifa da su fila de siempre. Las
 * retenciones de los gastos salen del libro, como las demás (ver
 * `retentionDetailRows`).
 */
export function expenseDetailRows(expenses: readonly ExpenseTaxInput[]): TaxDocRow[] {
  const rows: TaxDocRow[] = [];
  for (const e of expenses) {
    const base = {
      dateIso: e.dateIso,
      document: e.document,
      nit: e.supplierTaxId,
      party: e.supplierName,
      href: e.href,
    };
    const groups = expenseIvaGroupsOf(e).filter((g) => g.ivaCents !== 0);
    for (const g of groups) {
      rows.push({
        ...base,
        key: groups.length === 1 ? `exp:${e.expenseId}:iva` : `exp:${e.expenseId}:iva:${g.pct}`,
        kind: "iva",
        pct: g.pct,
        baseCents: g.baseCents,
        valorCents: g.ivaCents,
        nonDeductibleCents: Math.max(0, Math.min(g.ivaCents, g.nonDeductibleIvaCents)),
      });
    }
    if (e.incCents !== 0) {
      rows.push({
        ...base,
        key: `exp:${e.expenseId}:inc`,
        kind: "inc",
        pct: 0,
        baseCents: e.incBaseCents ?? e.baseCents,
        valorCents: e.incCents,
      });
    }
  }
  return rows.sort(byDateThenDoc);
}

const sortRet = (a: RetentionRow, b: RetentionRow) =>
  a.dateIso.localeCompare(b.dateIso) || (a.voucher ?? "").localeCompare(b.voucher ?? "") || a.key.localeCompare(b.key);

/**
 * Retenciones comprobante por comprobante, desde el libro. Solo entran las
 * líneas de cuentas que clasifican en una familia de RETENCIÓN; el resto
 * de líneas (IVA, INC…) se ignora aunque venga en la misma consulta.
 */
export function retentionDetailRows(
  lines: readonly RetentionLedgerLine[],
  accounts: readonly TaxAccount[],
  opts: { conceptsByCode?: ReadonlyMap<string, { kind: string; name: string }> } = {},
): RetentionDetail {
  const byCode = new Map<string, TaxAccount>();
  for (const a of accounts) byCode.set(a.code, a);
  const practicadas: RetentionRow[] = [];
  const aFavor: RetentionRow[] = [];
  for (const l of lines) {
    const account = byCode.get(l.accountCode) ?? {
      code: l.accountCode,
      name: "",
      type: l.accountCode.startsWith("2") ? "pasivo" : "activo",
    };
    const concept = opts.conceptsByCode?.get(l.accountCode) ?? null;
    const family = classifyTaxAccount(l.accountCode, account.type, concept?.kind);
    if (!RETENTION_FAMILIES.includes(family)) continue;
    const favor = family.endsWith("-favor");
    const valorCents = favor
      ? l.debitCents - l.creditCents
      : l.creditCents - l.debitCents;
    if (valorCents === 0) continue;
    const row: RetentionRow = {
      key: l.id,
      dateIso: l.dateIso,
      voucher: formatVoucherNumber(l.voucherNumber),
      source: l.source,
      nit: l.thirdPartyTaxId ?? null,
      party: l.thirdPartyName ?? null,
      accountCode: l.accountCode,
      accountName: account.name,
      conceptName: concept?.name ?? null,
      family,
      valorCents,
      voided: isAnnulled(l.status),
    };
    (favor ? aFavor : practicadas).push(row);
  }
  practicadas.sort(sortRet);
  aFavor.sort(sortRet);
  return { practicadas, aFavor };
}

const sum = (rows: readonly { valorCents: number }[]) =>
  rows.reduce((s, r) => s + r.valorCents, 0);

/** Arma el reporte completo a partir de sus tres fuentes. */
export function buildTaxesDetail({
  sales,
  purchases,
  ledgerLines,
  accounts,
  conceptsByCode,
  creditNotes = [],
  expenses = [],
}: {
  sales: readonly SaleTaxInput[];
  purchases: readonly PurchaseTaxInput[];
  /** Gastos con impuestos del período (origen aparte). */
  expenses?: readonly ExpenseTaxInput[];
  /** Notas crédito aceptadas del período: restan como documentos negativos. */
  creditNotes?: readonly CreditNoteTaxInput[];
  ledgerLines: readonly RetentionLedgerLine[];
  accounts: readonly TaxAccount[];
  conceptsByCode?: ReadonlyMap<string, { kind: string; name: string }>;
}): TaxesDetail {
  const salesRows = salesDetailRows(sales, creditNotes);
  const purchaseRows = purchaseDetailRows(purchases);
  const expenseRows = expenseDetailRows(expenses);
  const expenseDeductibleIva = expenseRows
    .filter((r) => r.kind === "iva")
    .reduce((s, r) => s + r.valorCents - (r.nonDeductibleCents ?? 0), 0);
  const { practicadas, aFavor } = retentionDetailRows(ledgerLines, accounts, { conceptsByCode });
  return {
    sales: salesRows,
    purchases: purchaseRows,
    expenses: expenseRows,
    practicadas,
    aFavor,
    stats: {
      ivaGeneradoCents: sum(salesRows.filter((r) => r.kind === "iva")),
      incGeneradoCents: sum(salesRows.filter((r) => r.kind === "inc")),
      // Compras + el IVA descontable de los gastos (lo que va a 240810).
      ivaDescontableCents: sum(purchaseRows) + expenseDeductibleIva,
      retencionesPracticadasCents: sum(practicadas),
      retencionesAFavorCents: sum(aFavor),
    },
  };
}

export type TaxesDetailCsvLabels = {
  sections: { sales: string; purchases: string; expenses?: string; practicadas: string; aFavor: string };
  /** Etiqueta del impuesto documental (IVA / Impoconsumo). */
  taxLabel: (kind: "iva" | "inc") => string;
  finalConsumer: string;
  unnumbered: string;
  voided: string;
  sourceLabel: (source: string) => string;
  /** Documento de una nota crédito en el CSV: «NC12 (nota crédito de FE345)». */
  creditNoteDocument: (document: string, reference: string) => string;
};

/** Concepto de una fila de retención: «Nombre del concepto (236505)» o «Nombre de cuenta (236505)». */
export function retentionConceptLabel(row: RetentionRow): string {
  const name = row.conceptName ?? row.accountName;
  return name ? `${name} (${row.accountCode})` : row.accountCode;
}

/** Fecha `yyyy-mm-dd` de un ISO, leída en UTC (misma regla que `fmt.ts`). */
export function isoDay(iso: string): string {
  return iso.slice(0, 10);
}

/**
 * Filas del CSV: Sección, Fecha, Documento, NIT, Tercero, Impuesto/Concepto,
 * Tarifa, Base, Valor y Hora (sólo cobros y recepciones; null en lo demás). Los montos van como número (= centavos) para que
 * `buildReportCsv` los escriba con coma decimal; la tarifa va como texto
 * («19 %») porque no es plata.
 */
export function taxesDetailCsvRows(
  detail: TaxesDetail,
  labels: TaxesDetailCsvLabels,
): (string | number | null)[][] {
  // Facturas (cobro) y compras (recepción) son instantes: su día y su HORA en
  // Bogotá (la hora va al final de la fila; el documento la pone junto a la
  // fecha), como en los auxiliares de la pantalla; notas crédito y gastos, su día.
  const doc = (section: string, r: TaxDocRow, instant: boolean): (string | number | null)[] => [
    section,
    instant && !r.reference ? taxRowDay(r.dateIso, "invoice")! : isoDay(r.dateIso),
    r.reference ? labels.creditNoteDocument(r.document, r.reference) : r.document,
    r.nit ?? "",
    r.party ?? labels.finalConsumer,
    labels.taxLabel(r.kind),
    `${r.pct} %`,
    r.baseCents,
    r.valorCents,
    instant && !r.reference ? taxRowTime(r.dateIso, "invoice") : null,
  ];
  const ret = (section: string, r: RetentionRow): (string | number | null)[] => [
    section,
    isoDay(r.dateIso),
    `${r.voucher ?? labels.unnumbered}${r.voided ? ` (${labels.voided})` : ""} · ${labels.sourceLabel(r.source)}`,
    r.nit ?? "",
    r.party ?? "",
    retentionConceptLabel(r),
    "",
    null,
    r.valorCents,
    null,
  ];
  return [
    ...detail.sales.map((r) => doc(labels.sections.sales, r, true)),
    ...detail.purchases.map((r) => doc(labels.sections.purchases, r, true)),
    ...(detail.expenses ?? []).map((r) => doc(labels.sections.expenses ?? labels.sections.purchases, r, false)),
    ...detail.practicadas.map((r) => ret(labels.sections.practicadas, r)),
    ...detail.aFavor.map((r) => ret(labels.sections.aFavor, r)),
  ];
}
