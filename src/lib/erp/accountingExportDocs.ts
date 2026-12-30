// Documentos de exportación (Excel/PDF) de las pestañas de Contabilidad:
// PYG del mes (con ventas por categoría), libros, gastos, comprobantes, plan
// de cuentas, activos, diferidos, presupuesto, bancos y estados. PURO: recibe las filas ya calculadas (las mismas de la pantalla)
// y los textos ya traducidos.
import { col, date, money, pct, text, type ExportCell, type ExportDoc, type ExportRow } from "@/lib/export/reportDoc";
import { LEGACY_EXPENSE_MAX_CENTS } from "./largeAmounts";
import type { CategoryLine, Pnl } from "./accounting";
import type { AssetDto } from "./activosQuery";
import type { BudgetExecutionRow } from "./budgets";
import type { DeferredItemDto } from "./deferredQuery";
import type { BankLineSortRow } from "./accountingClientSort";
import type { StatementLine, Statements } from "./reports";

export type Tr = (key: string, values?: Record<string, string | number>) => string;

type Common = {
  period: string;
  filters?: { label: string; value: string }[];
  totalLabel: string;
};

const pctOrNull = (p: number | null | undefined) => (p == null ? null : p / 100);

// ── PYG del mes ───────────────────────────────────────────────────────────

/**
 * El PYG de la pestaña, en su orden: ingresos (con propinas e impuesto
 * informativos), CMV y mermas restando, margen bruto, costo laboral (si el
 * módulo está), gastos por categoría, utilidad operativa; luego compras
 * informativas y prime cost. Las deducciones van en NEGATIVO (como el «−»
 * de la pantalla), así la columna suma. Segunda sección: ventas por
 * categoría en el orden de la pantalla.
 */
export function pnlDoc(
  pnl: Pnl,
  categories: readonly CategoryLine[],
  opts: Common & { t: Tr; month: string },
): ExportDoc {
  const { t } = opts;
  const rows: ExportRow[] = [
    { kind: "subtotal", cells: [text(t("pnlSales")), money(pnl.salesCents), pct(1)] },
    { level: 1, cells: [text(t("pnlTips")), money(pnl.tipsCents), pct(null)] },
    ...(pnl.taxesCents > 0 ? [{ level: 1, cells: [text(t("pnlTaxes")), money(pnl.taxesCents), pct(null)] }] : []),
    { cells: [text(t("pnlConsumption")), money(-pnl.consumptionCents), pct(null)] },
    { cells: [text(t("pnlWaste")), money(-pnl.wasteCents), pct(null)] },
    { kind: "subtotal", cells: [text(t("pnlGrossProfit")), money(pnl.grossProfitCents), pct(pctOrNull(pnl.grossMarginPct))] },
  ];
  if (pnl.labor) rows.push({ cells: [text(t("laborPnlLine")), money(-pnl.labor.totalCents), pct(null)] });
  rows.push({ kind: "heading", cells: [text(t("pnlExpenses")), money(null), pct(null)] });
  for (const e of pnl.expensesByCategory) {
    rows.push({
      level: 1,
      cells: [text(e.source === "non_inventory_purchases" ? t("nonInventoryPurchases") : e.category), money(-e.amountCents), pct(null)],
    });
  }
  rows.push({ kind: "subtotal", cells: [text(t("pnlExpenses")), money(-pnl.expensesCents), pct(null)] });
  rows.push({ kind: "total", cells: [text(t("pnlOperatingProfit")), money(pnl.operatingProfitCents), pct(pctOrNull(pnl.operatingMarginPct))] });
  rows.push({ cells: [text(t("pnlPurchasesInfo")), money(pnl.purchasesReceivedCents), pct(null)] });
  if (pnl.primeCostPct !== null) rows.push({ cells: [text(t("laborPrimeCost")), money(null), pct(pctOrNull(pnl.primeCostPct))] });

  // Mes sin operación: encabezados y «sin datos», no un PYG de ceros.
  const empty =
    !pnl.salesCents && !pnl.tipsCents && !pnl.taxesCents && !pnl.consumptionCents && !pnl.wasteCents &&
    !pnl.expensesCents && !pnl.purchasesReceivedCents && !(pnl.labor?.totalCents ?? 0);
  const sections: ExportDoc["sections"] = [
    { title: t("tabPnl"), columns: [col(t("csvConcept"), "text"), col(t("csvAmount"), "money"), col(t("pnlPctOfSales"), "pct")], rows: empty ? [] : rows },
  ];
  if (categories.length > 0) {
    const showCmv = categories.some((c) => c.cmvCents > 0);
    const sum = (k: "salesCents" | "cmvCents") => categories.reduce((s, c) => s + c[k], 0);
    const margin = (c: { salesCents: number; cmvCents: number }) => c.salesCents - c.cmvCents;
    const marginPct = (c: { salesCents: number; cmvCents: number }) => (c.salesCents > 0 ? margin(c) / c.salesCents : null);
    const totals = { salesCents: sum("salesCents"), cmvCents: sum("cmvCents") };
    sections.push({
      title: t("pnlSalesByCategory"),
      note: t("pnlSalesByCategoryNote"),
      columns: showCmv
        ? [col(t("catColCategory"), "text"), col(t("catColSales"), "money"), col(t("catColCmv"), "money"), col(t("catColMargin"), "money"), col(t("pnlPctMargin"), "pct")]
        : [col(t("catColCategory"), "text"), col(t("catColSales"), "money")],
      rows: [
        ...categories.map((c) => ({
          cells: showCmv
            ? [text(c.category), money(c.salesCents), money(c.cmvCents), money(margin(c)), pct(marginPct(c))]
            : [text(c.category), money(c.salesCents)],
        })),
        {
          kind: "total" as const,
          cells: showCmv
            ? [text(t("catTotal")), money(totals.salesCents), money(totals.cmvCents), money(margin(totals)), pct(marginPct(totals))]
            : [text(t("catTotal")), money(totals.salesCents)],
        },
      ],
    });
  }
  return { fileBase: `pyg-${opts.month}`, title: t("pnlExportTitle"), period: opts.period, filters: opts.filters ?? [], sections, landscape: false };
}

// ── Libro de ventas ───────────────────────────────────────────────────────

export type SalesBookExportRow = {
  date: string | null;
  code: string;
  table: string;
  subtotalCents: number;
  tipCents: number;
  taxCents: number;
  totalCents: number;
  methods: string;
  invoice: string;
  /** Nota crédito (en negativo, con la factura que ajusta). */
  creditNote?: boolean;
};

export function salesBookDoc(rows: readonly SalesBookExportRow[], opts: Common & { t: Tr; month: string }): ExportDoc {
  const { t } = opts;
  const sum = (k: "subtotalCents" | "tipCents" | "taxCents" | "totalCents") => rows.reduce((s, r) => s + r[k], 0);
  return {
    fileBase: `libro-ventas-${opts.month}`,
    title: t("bookSalesTitle"),
    period: opts.period,
    filters: opts.filters ?? [],
    landscape: true,
    sections: [
      {
        title: t("bookSales"),
        columns: [
          col(t("csvDate"), "date"),
          col(t("csvOrderCode"), "text"),
          col(t("csvTable"), "text"),
          col(t("csvSubtotal"), "money"),
          col(t("csvTip"), "money"),
          col(t("csvTax"), "money"),
          col(t("csvTotal"), "money"),
          col(t("csvPaymentMethods"), "text"),
          col(t("csvInvoiceNumber"), "text"),
        ],
        rows: [
          ...rows.map((r) => ({
            cells: [date(r.date), text(r.code), text(r.table), money(r.subtotalCents), money(r.tipCents), money(r.taxCents), money(r.totalCents), text(r.methods), text(r.invoice)],
          })),
          ...(rows.length ? [{
            kind: "total" as const,
            cells: [date(null), text(opts.totalLabel), text(""), money(sum("subtotalCents")), money(sum("tipCents")), money(sum("taxCents")), money(sum("totalCents")), text(""), text("")],
          }] : []),
        ],
      },
    ],
  };
}

// ── Libro de compras ──────────────────────────────────────────────────────

export type PurchasesBookExportRow = {
  date: string | null;
  po: string;
  supplier: string;
  supplierInvoice: string;
  netCents: number;
  ivaCents: number;
  incCents: number;
  retefuenteCents: number;
  reteIvaCents: number;
  reteIcaCents: number;
  totalCents: number;
  dueDate: string | null;
  paidDate: string | null;
};

type PurchaseMoney = "netCents" | "ivaCents" | "incCents" | "retefuenteCents" | "reteIvaCents" | "reteIcaCents" | "totalCents";

export function purchasesBookDoc(rows: readonly PurchasesBookExportRow[], opts: Common & { t: Tr; month: string }): ExportDoc {
  const { t } = opts;
  const sum = (k: PurchaseMoney) => rows.reduce((s, r) => s + r[k], 0);
  const moneyKeys: PurchaseMoney[] = ["netCents", "ivaCents", "incCents", "retefuenteCents", "reteIvaCents", "reteIcaCents", "totalCents"];
  return {
    fileBase: `libro-compras-${opts.month}`,
    title: t("bookPurchasesTitle"),
    period: opts.period,
    filters: opts.filters ?? [],
    landscape: true,
    sections: [
      {
        title: t("bookPurchases"),
        labelColumn: 2,
        columns: [
          col(t("csvDate"), "date"),
          col(t("csvPoNumber"), "text"),
          col(t("csvSupplier"), "text"),
          col(t("csvSupplierInvoice"), "text"),
          col(t("csvNet"), "money"),
          col(t("csvIva"), "money"),
          col(t("csvInc"), "money"),
          col(t("csvRetefuente"), "money"),
          col(t("csvReteIva"), "money"),
          col(t("csvReteIca"), "money"),
          col(t("csvTotal"), "money"),
          col(t("csvDueDate"), "date"),
          col(t("csvPaidDate"), "date"),
        ],
        rows: [
          ...rows.map((r) => ({
            cells: [date(r.date), text(r.po), text(r.supplier), text(r.supplierInvoice), ...moneyKeys.map((k) => money(r[k])), date(r.dueDate), date(r.paidDate)],
          })),
          ...(rows.length ? [{ kind: "total" as const, cells: [date(null), text(opts.totalLabel), text(""), text(""), ...moneyKeys.map((k) => money(sum(k))), date(null), date(null)] }] : []),
        ],
      },
    ],
  };
}

// ── Gastos ────────────────────────────────────────────────────────────────

export type ExpenseExportRow = {
  number: string;
  date: string | null;
  category: string;
  description: string;
  supplier: string;
  amountCents: number;
  supplierTaxId: string;
  document: string;
  netCents: number;
  ivaCents: number;
  incCents: number;
  retefuenteCents: number;
  reteIvaCents: number;
  reteIcaCents: number;
  payableCents: number | null;
  /** Ítems del gasto (los que valen; uno si el gasto es de una línea). */
  items?: readonly ExpenseExportItem[];
};

/** Un ítem de un gasto en la hoja «Detalle por ítem». */
export type ExpenseExportItem = {
  description: string;
  /** «514505 · Mantenimiento» (la cuenta que usa el motor). */
  account: string;
  costCenter: string;
  subtotalCents: number;
  discountCents: number;
  baseCents: number;
  ivaPct: number;
  ivaCents: number;
  incCents: number;
  costCents: number;
};

// En una exportación con gastos grandes un centavo puede separar un
// importe del tope. Mostrarlo también en COP, en la cabecera y los ítems.
function expenseMoney(cents: number | null): ExportCell {
  return cents != null && cents % 100 !== 0 ? { k: "money", cents, showCents: true } : money(cents);
}

type ItemMoney = "subtotalCents" | "discountCents" | "baseCents" | "ivaCents" | "incCents" | "costCents";

/**
 * Hoja «Detalle por ítem»: una fila por ítem con su cuenta, centro, valor,
 * descuento, base, tarifa, IVA, INC y costo. Sólo si algún gasto exportado
 * tiene VARIOS ítems: con gastos de una línea el archivo queda como siempre.
 * Su total de costo es el total de «Monto» de la hoja de gastos.
 */
function expenseItemsSection(rows: readonly ExpenseExportRow[], t: Tr, totalLabel: string, amount: typeof expenseMoney) {
  if (!rows.some((r) => (r.items?.length ?? 0) > 1)) return [];
  const flat = rows.flatMap((r) => (r.items ?? []).map((i) => ({ r, i })));
  const keys: ItemMoney[] = ["subtotalCents", "discountCents", "baseCents"];
  const after: ItemMoney[] = ["ivaCents", "incCents", "costCents"];
  const sum = (k: ItemMoney) => flat.reduce((s, x) => s + x.i[k], 0);
  return [
    {
      title: t("expensesItemsSection"),
      labelColumn: 0,
      columns: [
        col(t("csvExpenseNumber"), "text"),
        col(t("csvDate"), "date"),
        col(t("csvCategory"), "text"),
        col(t("csvItem"), "text"),
        col(t("csvAccount"), "text"),
        col(t("csvCostCenter"), "text"),
        col(t("csvSubtotal"), "money"),
        col(t("csvDiscount"), "money"),
        col(t("csvNet"), "money"),
        col(t("csvIvaRate"), "pct"),
        col(t("csvIva"), "money"),
        col(t("csvInc"), "money"),
        col(t("csvCost"), "money"),
      ],
      rows: [
        ...flat.map(({ r, i }) => ({
          cells: [
            text(r.number), date(r.date), text(r.category), text(i.description), text(i.account), text(i.costCenter),
            ...keys.map((k) => amount(i[k])), pct(i.ivaPct / 100), ...after.map((k) => amount(i[k])),
          ],
        })),
        {
          kind: "total" as const,
          cells: [
            text(totalLabel), date(null), text(""), text(""), text(""), text(""),
            ...keys.map((k) => amount(sum(k))), pct(null), ...after.map((k) => amount(sum(k))),
          ],
        },
      ],
    },
  ];
}

type ExpenseMoney = "amountCents" | "netCents" | "ivaCents" | "incCents" | "retefuenteCents" | "reteIvaCents" | "reteIcaCents";

/** Compra de insumos no inventariables recibida en el mes (va al PYG como gasto). */
export type NonInventoryExportRow = { date: string | null; supplier: string; document: string; amountCents: number };

/**
 * La lista de gastos tal como se ve (período, búsqueda, proveedor, concepto,
 * cuenta, estado y orden). «Monto» es el costo (lo del PYG); a la derecha el
 * documento, los impuestos y el total a pagar al proveedor.
 */
export function expensesDoc(
  rows: readonly ExpenseExportRow[],
  opts: Common & {
    t: Tr;
    fileBase: string;
    /**
     * Compras no inventariables del mes: no están en la lista de gastos pero
     * sí en el PYG. Van en su propia sección (con su total) para que la de
     * gastos sea idéntica a la lista.
     */
    nonInventory?: readonly NonInventoryExportRow[];
  },
): ExportDoc {
  const { t } = opts;
  const sum = (k: ExpenseMoney) => rows.reduce((s, r) => s + r[k], 0);
  const payable = rows.reduce((s, r) => s + (r.payableCents ?? 0), 0);
  const large = rows.some(r => Math.max(r.amountCents, r.netCents + r.ivaCents + r.incCents,
    r.items?.reduce((s, l) => s + l.subtotalCents, 0) ?? 0) > LEGACY_EXPENSE_MAX_CENTS);
  const amount = large ? expenseMoney : money;
  const moneyKeys: ExpenseMoney[] = ["netCents", "ivaCents", "incCents", "retefuenteCents", "reteIvaCents", "reteIcaCents"];
  return {
    fileBase: opts.fileBase,
    title: t("expensesExportTitle"),
    period: opts.period,
    filters: opts.filters ?? [],
    landscape: true,
    sections: [
      {
        title: t("tabExpenses"),
        labelColumn: 2,
        columns: [
          col(t("csvExpenseNumber"), "text"),
          col(t("csvDate"), "date"),
          col(t("csvCategory"), "text"),
          col(t("csvDescription"), "text"),
          col(t("csvSupplier"), "text"),
          col(t("csvAmount"), "money"),
          col(t("csvSupplierTaxId"), "text"),
          col(t("csvDocument"), "text"),
          col(t("csvNet"), "money"),
          col(t("csvIva"), "money"),
          col(t("csvInc"), "money"),
          col(t("csvRetefuente"), "money"),
          col(t("csvReteIva"), "money"),
          col(t("csvReteIca"), "money"),
          col(t("csvPayable"), "money"),
        ],
        rows: [
          ...rows.map((r) => ({
            cells: [
              text(r.number), date(r.date), text(r.category), text(r.description), text(r.supplier), amount(r.amountCents),
              text(r.supplierTaxId), text(r.document), ...moneyKeys.map((k) => amount(r[k])), amount(r.payableCents),
            ],
          })),
          // El rótulo en la 1.ª columna: es la que el PDF repite si parte la tabla.
          ...(rows.length
            ? [
                {
                  kind: "total" as const,
                  cells: [text(opts.totalLabel), date(null), text(""), text(""), text(""), amount(sum("amountCents")), text(""), text(""), ...moneyKeys.map((k) => amount(sum(k))), amount(payable)],
                },
              ]
            : []),
        ],
      },
      ...expenseItemsSection(rows, t, opts.totalLabel, amount),
      ...(opts.nonInventory?.length
        ? [
            {
              title: t("nonInventoryPurchases"),
              // Dicho en el propio archivo: por qué estas filas no están en la hoja de gastos.
              note: `${t("nonInventoryExportNote")} ${t("nonInventoryPurchasesTiming")}`,
              columns: [col(t("csvDate"), "date"), col(t("csvSupplier"), "text"), col(t("csvDocument"), "text"), col(t("csvAmount"), "money")],
              rows: [
                ...opts.nonInventory.map((r) => ({ cells: [date(r.date), text(r.supplier), text(r.document), money(r.amountCents)] })),
                {
                  kind: "total" as const,
                  cells: [date(null), text(opts.totalLabel), text(""), money(opts.nonInventory.reduce((s, r) => s + r.amountCents, 0))],
                },
              ],
              labelColumn: 1,
            },
          ]
        : []),
    ],
  };
}

// ── Comprobantes ──────────────────────────────────────────────────────────

export type EntryExportLine = {
  accountCode: string;
  accountName: string;
  costCenter: string;
  debitCents: number;
  creditCents: number;
};

export type EntryExportRow = {
  date: string;
  voucher: string;
  source: string;
  memo: string;
  thirdParty: string;
  thirdPartyTaxId: string;
  lines: EntryExportLine[];
};

/** Comprobantes detallados: una fila por línea, subtotal por comprobante y total. */
export function entriesDoc(entries: readonly EntryExportRow[], opts: Common & { t: Tr; desde: string; hasta: string; title: string }): ExportDoc {
  const { t } = opts;
  const rows: ExportRow[] = [];
  let debit = 0;
  let credit = 0;
  for (const e of entries) {
    const head = [date(e.date), text(e.voucher), text(e.source), text(e.memo), text(e.thirdParty), text(e.thirdPartyTaxId)];
    let d = 0;
    let c = 0;
    for (const l of e.lines) {
      rows.push({ cells: [...head, text(l.accountCode), text(l.accountName), text(l.costCenter), money(l.debitCents), money(l.creditCents)] });
      d += l.debitCents;
      c += l.creditCents;
    }
    // Subtotal del comprobante: lo identifican fecha, número y origen (la glosa y el tercero ya van en sus líneas).
    rows.push({ kind: "subtotal", cells: [head[0]!, head[1]!, head[2]!, text(""), text(""), text(""), text(""), text(""), text(""), money(d), money(c)] });
    debit += d;
    credit += c;
  }
  if (rows.length) rows.push({ kind: "total", cells: [date(null), text(opts.totalLabel), text(""), text(""), text(""), text(""), text(""), text(""), text(""), money(debit), money(credit)] });
  return {
    fileBase: `comprobantes-${opts.desde}-a-${opts.hasta}`,
    title: opts.title,
    period: opts.period,
    filters: opts.filters ?? [],
    landscape: true,
    sections: [
      {
        title: opts.title,
        labelColumn: 3,
        columns: [
          col(t("csvDate"), "date"),
          col(t("csvVoucher"), "text"),
          col(t("csvSource"), "text"),
          col(t("csvMemo"), "text"),
          col(t("csvThirdParty"), "text"),
          col(t("csvTaxId"), "text"),
          col(t("csvAccount"), "text"),
          col(t("csvAccountName"), "text"),
          col(t("csvCostCenter"), "text"),
          col(t("csvDebit"), "money"),
          col(t("csvCredit"), "money"),
        ],
        rows,
      },
    ],
  };
}

// ── Plan de cuentas ───────────────────────────────────────────────────────

export type ChartExportRow = {
  code: string;
  name: string;
  type: string;
  nature: string;
  postable: boolean;
  active: boolean;
  level: number;
};

/**
 * El plan en el orden del árbol de la pantalla. Las columnas van en el orden
 * que lee «Importar plan de cuentas» (código, nombre, naturaleza, imputable),
 * con tipo y estado al final: copiar las celdas del Excel y pegarlas en la
 * importación devuelve el mismo plan.
 */
export function chartDoc(
  rows: readonly ChartExportRow[],
  opts: Omit<Common, "totalLabel" | "period"> & { t: Tr; yes: string; no: string; typeLabel: (type: string) => string },
): ExportDoc {
  const { t } = opts;
  return {
    fileBase: "plan-de-cuentas",
    title: t("tabChart"),
    period: null,
    filters: opts.filters ?? [],
    landscape: false,
    sections: [
      {
        title: t("tabChart"),
        labelColumn: 1,
        columns: [
          col(t("chartCodeLabel"), "text"),
          col(t("chartNameLabel"), "text"),
          col(t("chartColNature"), "text"),
          col(t("chartColPostable"), "text"),
          col(t("chartColType"), "text"),
          col(t("chartColActive"), "text"),
        ],
        rows: rows.map((a) => ({
          kind: a.level <= 2 ? ("heading" as const) : ("row" as const),
          level: Math.max(0, a.level - 1),
          cells: [
            text(a.code),
            text(a.name),
            text(a.nature === "debito" ? t("natDebit") : t("natCredit")),
            text(a.postable ? opts.yes : opts.no),
            text(opts.typeLabel(a.type)),
            text(a.active ? opts.yes : opts.no),
          ],
        })),
      },
    ],
  };
}

// ── Activos fijos ─────────────────────────────────────────────────────────

export function assetsDoc(assets: readonly AssetDto[], opts: Common & { t: Tr }): ExportDoc {
  const { t } = opts;
  const sum = (k: "purchaseCents" | "depreciatedCents" | "bookValueCents") => assets.reduce((s, a) => s + a[k], 0);
  return {
    fileBase: "activos-fijos",
    title: t("tabActivos"),
    period: opts.period,
    filters: opts.filters ?? [],
    landscape: true,
    sections: [
      {
        title: t("tabActivos"),
        labelColumn: 1,
        columns: [
          col(t("assetColCode"), "text"),
          col(t("assetColName"), "text"),
          col(t("assetPurchaseDate"), "date"),
          col(t("assetColPurchase"), "money"),
          col(t("assetColDepreciated"), "money"),
          col(t("assetColBook"), "money"),
          col(t("assetColLife"), "text"),
          col(t("assetColStatus"), "text"),
        ],
        rows: [
          ...assets.map((a) => ({
            cells: [
              text(a.code),
              text(a.name),
              date(a.purchaseDate),
              money(a.purchaseCents),
              money(a.depreciatedCents),
              money(a.bookValueCents),
              text(t("assetLifeProgress", { posted: a.postedMonths, total: a.usefulLifeMonths })),
              text(a.active ? t("assetStatusActive") : t("assetStatusDisposed")),
            ],
          })),
          ...(assets.length ? [{
            kind: "total" as const,
            cells: [text(""), text(opts.totalLabel), date(null), money(sum("purchaseCents")), money(sum("depreciatedCents")), money(sum("bookValueCents")), text(""), text("")],
          }] : []),
        ],
      },
    ],
  };
}

// ── Diferidos ─────────────────────────────────────────────────────────────

export function deferredDoc(items: readonly DeferredItemDto[], opts: Common & { t: Tr }): ExportDoc {
  const { t } = opts;
  const sum = (k: "totalCents" | "amortizedCents" | "balanceCents") => items.reduce((s, i) => s + i[k], 0);
  return {
    fileBase: "diferidos",
    title: t("title"),
    period: opts.period,
    filters: opts.filters ?? [],
    landscape: true,
    sections: [
      {
        title: t("title"),
        columns: [
          col(t("colName"), "text"),
          col(t("colKind"), "text"),
          col(t("fStartDate"), "date"),
          col(t("colTotal"), "money"),
          col(t("colAmortized"), "money"),
          col(t("colBalance"), "money"),
          col(t("colMonths"), "text"),
          col(t("colStatus"), "text"),
        ],
        rows: [
          ...items.map((i) => ({
            cells: [
              text(i.name),
              text(i.kind === "expense" ? t("kindExpense") : t("kindIncome")),
              date(i.startDate),
              money(i.totalCents),
              money(i.amortizedCents),
              money(i.balanceCents),
              text(t("monthsOf", { posted: i.postedMonths, total: i.months })),
              text(i.status === "closed" ? t("statusClosed") : t("statusActive")),
            ],
          })),
          ...(items.length ? [{
            kind: "total" as const,
            cells: [text(opts.totalLabel), text(""), date(null), money(sum("totalCents")), money(sum("amortizedCents")), money(sum("balanceCents")), text(""), text("")],
          }] : []),
        ],
      },
    ],
  };
}

// ── Presupuesto (ejecución del mes) ───────────────────────────────────────

export function budgetDoc(rows: readonly BudgetExecutionRow[], opts: Common & { t: Tr; month: string }): ExportDoc {
  const { t } = opts;
  const sum = (k: "budgetCents" | "actualCents" | "varianceCents") => rows.reduce((s, r) => s + r[k], 0);
  const budget = sum("budgetCents");
  return {
    fileBase: `presupuesto-${opts.month}`,
    title: t("tabPresupuesto"),
    period: opts.period,
    filters: opts.filters ?? [],
    landscape: true,
    sections: [
      {
        title: t("budgetExecTitle", { period: opts.period }),
        labelColumn: 1,
        columns: [
          col(t("budgetColAccount"), "text"),
          col(t("chartNameLabel"), "text"),
          col(t("budgetColCenter"), "text"),
          col(t("budgetColBudget"), "money"),
          col(t("budgetColActual"), "money"),
          col(t("budgetColVariance"), "money"),
          col(t("budgetColPct"), "pct"),
          col(t("assetColStatus"), "text"),
        ],
        rows: [
          ...rows.map((r) => ({
            cells: [
              text(r.accountCode),
              text(r.month === null ? `${r.accountName} (${t("budgetAnnualBadge")})` : r.accountName),
              text(r.costCenterName ?? t("budgetCenterGeneral")),
              money(r.budgetCents),
              money(r.actualCents),
              money(r.varianceCents),
              pct(r.pct === null ? null : r.pct / 100),
              text(r.status ? t(`budgetStatus_${r.status}`) : ""),
            ],
          })),
          ...(rows.length ? [{
            kind: "total" as const,
            cells: [
              text(""), text(opts.totalLabel), text(""), money(budget), money(sum("actualCents")), money(sum("varianceCents")),
              pct(budget > 0 ? sum("actualCents") / budget : null), text(""),
            ],
          }] : []),
        ],
      },
    ],
  };
}

// ── Bancos (movimientos pendientes de conciliar) ──────────────────────────

export function bankDoc(lines: readonly BankLineSortRow[], opts: Common & { t: Tr }): ExportDoc {
  const { t } = opts;
  return {
    fileBase: "bancos-pendientes",
    title: t("tabBancos"),
    period: opts.period,
    filters: opts.filters ?? [],
    landscape: false,
    sections: [
      {
        title: t("bankPendingCount", { count: lines.length }),
        labelColumn: 1,
        columns: [col(t("bankColDate"), "date"), col(t("bankColDescription"), "text"), col(t("bankColAmount"), "money")],
        rows: [
          ...lines.map((l) => ({ cells: [date(l.date.slice(0, 10)), text(l.description), money(l.amountCents)] })),
          ...(lines.length ? [{ kind: "total" as const, cells: [date(null), text(opts.totalLabel), money(lines.reduce((s, l) => s + l.amountCents, 0))] }] : []),
        ],
      },
    ],
  };
}

// ── Estados del mes (pestaña Estados) ─────────────────────────────────────

/**
 * Los tres estados de la pestaña, con las MISMAS cifras (movimiento del mes
 * según el Libro Diario): resultados con costos y gastos en negativo,
 * situación financiera por grupos y balance de comprobación.
 */
export function statementsDoc(st: Statements, opts: Common & { t: Tr; month: string }): ExportDoc {
  const { t } = opts;
  const cols3 = [col(t("chartCodeLabel"), "text"), col(t("jAccount"), "text"), col(t("csvAmount"), "money")];
  const lines = (ls: readonly StatementLine[], sign = 1): ExportRow[] =>
    ls.map((l) => ({ level: 1, cells: [text(l.code), text(l.name), money(sign * l.amountCents)] }));
  const sub = (label: string, cents: number, kind: "subtotal" | "total" = "subtotal"): ExportRow => ({
    kind,
    cells: [text(""), text(label), money(cents)],
  });
  const head = (label: string): ExportRow => ({ kind: "heading", cells: [text(""), text(label), money(null)] });
  const { income: inc, balance: bal, trial } = st;
  // Mes sin movimientos: cada estado sale con sus encabezados y «sin datos», no con una cascada de ceros.
  const incomeEmpty = !inc.ingresos.length && !inc.costos.length && !inc.gastos.length && !inc.utilidadOperacionalCents;
  const balanceEmpty = !bal.activo.length && !bal.pasivo.length && !bal.patrimonio.length && !bal.activoCents && !bal.resultadoCents;
  return {
    fileBase: `estados-${opts.month}`,
    title: t("tabEstados"),
    period: opts.period,
    filters: opts.filters ?? [],
    sections: [
      {
        title: t("stIncome"),
        labelColumn: 1,
        columns: cols3,
        rows: incomeEmpty ? [] : [
          ...lines(inc.ingresos),
          sub(t("stIngresos"), inc.ingresosCents),
          ...lines(inc.costos, -1),
          sub(t("stCostos"), -inc.costosCents),
          sub(t("stUtilidadBruta"), inc.utilidadBrutaCents, "total"),
          ...lines(inc.gastos, -1),
          sub(t("stGastos"), -inc.gastosCents),
          sub(t("stUtilidadOper"), inc.utilidadOperacionalCents, "total"),
        ],
      },
      {
        title: t("stBalance"),
        note: bal.balanced ? t("stBalancedOk") : t("stUnbalanced"),
        labelColumn: 1,
        columns: cols3,
        rows: balanceEmpty ? [] : [
          head(t("stActivo")),
          ...lines(bal.activo),
          sub(t("stActivoTotal"), bal.activoCents),
          head(t("stPasivo")),
          ...lines(bal.pasivo),
          sub(t("stPasivoTotal"), bal.pasivoCents),
          head(t("stPatrimonio")),
          ...lines(bal.patrimonio),
          { level: 1, cells: [text(""), text(t("stResultado")), money(bal.resultadoCents)] },
          sub(t("stPatrimonioTotal"), bal.patrimonioTotalCents),
          sub(t("stPasivoPatrimonio"), bal.pasivoCents + bal.patrimonioTotalCents, "total"),
        ],
      },
      {
        title: t("stTrial"),
        note: trial.balanced ? t("stBalancedOk") : t("stUnbalanced"),
        labelColumn: 1,
        columns: [col(t("chartCodeLabel"), "text"), col(t("jAccount"), "text"), col(t("jDebit"), "money"), col(t("jCredit"), "money")],
        rows: [
          ...trial.rows.map((r) => ({
            cells: [text(r.code), text(r.name), money(r.debitCents || null), money(r.creditCents || null)],
          })),
          ...(trial.rows.length ? [{ kind: "total" as const, cells: [text(""), text(t("stTotales")), money(trial.totalDebitCents), money(trial.totalCreditCents)] }] : []),
        ],
      },
    ],
  };
}
