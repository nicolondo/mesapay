// Documentos de exportación (Excel/PDF) de los reportes contables de
// /operator/reportes: estado de resultado, estado de situación financiera,
// balance de prueba, libro mayor, libro diario y cartera. PURO: recibe los
// mismos datos que la pantalla y los textos ya traducidos; no consulta nada.
import { formatVoucherNumber } from "@/lib/erp/journalManual";
import { col, date, int, money, text, type ExportDoc, type ExportRow, type RowKind } from "@/lib/export/reportDoc";
import type { BalanceSheet, BalanceSheetRow } from "./balanceSheet";
import type { AgingBucket, PartnerSummary } from "./cartera";
import type { DailyBook } from "./dailyBook";
import type { GeneralLedger } from "./generalLedger";
import type { IncomeStatement, StatementRowVariant } from "./incomeStatement";
import type { StatementLabel } from "./statementLabel";
import type { TrialBalance } from "./trialBalance";

/** Traductor de un namespace (next-intl). */
export type Tr = (key: string, values?: Record<string, string | number>) => string;

type Common = {
  /** Período ya formateado, tal como lo muestra la pantalla. */
  period: string;
  filters?: { label: string; value: string }[];
  /** Rótulo de la fila de total («Total»). */
  totalLabel: string;
};

const KIND_OF: Partial<Record<StatementRowVariant, RowKind>> = {
  head: "heading",
  group: "subtotal",
  subtotal: "subtotal",
  total: "total",
};

// ── Estado de resultado (PYG) ─────────────────────────────────────────────

export function incomeStatementDoc(
  stmt: IncomeStatement,
  opts: Common & { t: Tr; label: (l: StatementLabel) => string },
): ExportDoc {
  const { t, label } = opts;
  // Sin movimientos de resultado: encabezados y «sin datos», no una cascada de ceros.
  const hasFigures = stmt.rows.some((r) => r.variant !== "note" && !!r.valueCents);
  const rows: ExportRow[] = (hasFigures ? stmt.rows : [])
    .filter((r) => r.variant !== "note")
    .map((r) => ({
      kind: KIND_OF[r.variant] ?? "row",
      level: r.variant === "head" ? 0 : r.depth,
      cells: [text(r.code), text(label(r.label)), money(r.valueCents)],
    }));
  const sections: ExportDoc["sections"] = [
    { title: t("isTitle"), labelColumn: 1, columns: [col(t("csvCode"), "text"), col(t("csvConcept"), "text"), col(t("colValue"), "money")], rows },
  ];
  // Varios meses: el resumen mensual de la pantalla, con su total.
  if (hasFigures && stmt.months.length > 1) {
    const sum = (k: "incomeCents" | "costCents" | "expensesCents" | "incomeTaxCents" | "resultCents") =>
      stmt.months.reduce((s, m) => s + m[k], 0);
    sections.push({
      title: t("isMonthlyTitle"),
      columns: [
        col(t("isColMonth"), "text"),
        col(t("isColIncome"), "money"),
        col(t("isColCosts"), "money"),
        col(t("isColExpenses"), "money"),
        col(t("isColTax"), "money"),
        col(t("isColResult"), "money"),
      ],
      rows: [
        ...stmt.months.map((m) => ({
          cells: [text(m.key), money(m.incomeCents), money(m.costCents), money(m.expensesCents), money(m.incomeTaxCents), money(m.resultCents)],
        })),
        {
          kind: "total" as const,
          cells: [text(opts.totalLabel), money(sum("incomeCents")), money(sum("costCents")), money(sum("expensesCents")), money(sum("incomeTaxCents")), money(sum("resultCents"))],
        },
      ],
    });
  }
  return {
    fileBase: `estado-resultado-${stmt.period.desde}-a-${stmt.period.hasta}`,
    title: t("isTitle"),
    period: opts.period,
    filters: opts.filters ?? [],
    sections,
    landscape: false,
  };
}

// ── Estado de situación financiera ────────────────────────────────────────

export function balanceSheetDoc(bs: BalanceSheet, opts: Common & { t: Tr }): ExportDoc {
  const { t } = opts;
  const rows: ExportRow[] = [];
  const section = (name: string, list: readonly BalanceSheetRow[], totalLabel: string, total: number) => {
    rows.push({ kind: "heading", cells: [text(""), text(name), money(null)] });
    for (const r of list) {
      rows.push({
        kind: r.hasChildren || r.emphasis ? "subtotal" : "row",
        level: r.depth + 1,
        cells: [text(r.code), text(r.name), money(r.valueCents)],
      });
    }
    rows.push({ kind: "subtotal", cells: [text(""), text(totalLabel), money(total)] });
  };
  section(t("bsActivo"), bs.sections.activo.rows, t("bsTotalActivo"), bs.sections.activo.totalCents);
  section(t("bsPasivo"), bs.sections.pasivo.rows, t("bsTotalPasivo"), bs.sections.pasivo.totalCents);
  section(t("bsPatrimonio"), bs.sections.patrimonio.rows, t("bsTotalPatrimonio"), bs.sections.patrimonio.totalCents);
  rows.push({ kind: "total", cells: [text(""), text(t("bsTotalPasivoPatrimonio")), money(bs.totals.totalPasivoPatrimonioCents)] });
  // Sin una sola cuenta con saldo (ni utilidad): encabezados y «sin datos».
  const empty =
    !bs.sections.activo.rows.length && !bs.sections.pasivo.rows.length &&
    bs.sections.patrimonio.rows.every((r) => !r.valueCents) && !bs.totals.totalPasivoPatrimonioCents;
  if (empty) rows.length = 0;
  return {
    fileBase: `estado-situacion-financiera-${bs.cutoff}`,
    title: t("bsTitle"),
    period: opts.period,
    filters: opts.filters ?? [],
    sections: [
      { title: t("bsTitle"), labelColumn: 1, columns: [col(t("csvCode"), "text"), col(t("colAccount"), "text"), col(t("colValue"), "money")], rows },
    ],
    landscape: false,
  };
}

// ── Balance de prueba ─────────────────────────────────────────────────────

export function trialBalanceDoc(
  tb: TrialBalance,
  opts: Common & { t: Tr; period: string; desde: string; hasta: string },
): ExportDoc {
  const { t } = opts;
  const rows: ExportRow[] = tb.rows.map((r) => ({
    kind: r.hasChildren ? "subtotal" : "row",
    level: r.depth,
    cells: [text(r.code), text(r.name), money(r.initialCents), money(r.debitCents), money(r.creditCents), money(r.finalCents)],
  }));
  if (rows.length) rows.push({
    kind: "total",
    cells: [text(""), text(tb.filtered ? t("filteredTotals") : opts.totalLabel), money(tb.totals.initialCents), money(tb.totals.debitCents), money(tb.totals.creditCents), money(tb.totals.finalCents)],
  });
  return {
    fileBase: `balance-prueba-${opts.desde}-a-${opts.hasta}`,
    title: t("tbTitle"),
    period: opts.period,
    filters: opts.filters ?? [],
    sections: [
      {
        title: t("tbTitle"),
        labelColumn: 1,
        columns: [
          col(t("csvCode"), "text"),
          col(t("colAccount"), "text"),
          col(t("colInitial"), "money"),
          col(t("colDebits"), "money"),
          col(t("colCredits"), "money"),
          col(t("colFinal"), "money"),
        ],
        rows,
      },
    ],
    landscape: true,
  };
}

// ── Libro mayor ───────────────────────────────────────────────────────────

export function generalLedgerDoc(
  ledger: GeneralLedger,
  opts: Common & { t: Tr; desde: string; hasta: string; account?: string | null; sourceLabel: (s: string) => string },
): ExportDoc {
  const { t } = opts;
  const rows: ExportRow[] = [];
  for (const a of ledger.accounts) {
    rows.push({ kind: "heading", cells: [text(`${a.code} · ${a.name}`), date(null), text(""), text(""), text(""), money(null), money(null), money(null)] });
    rows.push({ level: 1, cells: [text(t("glInitial")), date(null), text(""), text(""), text(""), money(null), money(null), money(a.initialCents)] });
    for (const m of a.movements) {
      rows.push({
        level: 1,
        cells: [
          text([m.voided ? t("voided") : null, m.memo].filter(Boolean).join(" · ")),
          date(m.date.slice(0, 10)),
          text(formatVoucherNumber(m.voucherNumber) || t("unnumbered")),
          text(opts.sourceLabel(m.source)),
          text(""),
          money(m.debitCents),
          money(m.creditCents),
          money(m.runningCents),
        ],
      });
    }
    rows.push({ kind: "subtotal", cells: [text(`${a.code} · ${a.name}`), date(null), text(""), text(""), text(""), money(a.debitCents), money(a.creditCents), money(a.balanceCents)] });
  }
  if (rows.length) rows.push({ kind: "total", cells: [text(opts.totalLabel), date(null), text(""), text(""), text(""), money(ledger.totals.debitCents), money(ledger.totals.creditCents), money(null)] });
  const columns = [
    col(t("colDescription"), "text"),
    col(t("colDate"), "date"),
    col(t("colVoucher"), "text"),
    col(t("colSource"), "text"),
    col("", "text"),
    col(t("colDebit"), "money"),
    col(t("colCredit"), "money"),
    col(t("colRunning"), "money"),
  ];
  // La columna vacía sólo separaba en el CSV: fuera.
  const keep = columns.map((c, i) => i).filter((i) => i !== 4);
  return {
    fileBase: `libro-mayor${opts.account ? `-${opts.account}` : ""}-${opts.desde}-a-${opts.hasta}`,
    title: t("glTitle"),
    period: opts.period,
    filters: opts.filters ?? [],
    sections: [
      {
        title: t("glTitle"),
        columns: keep.map((i) => columns[i]!),
        rows: rows.map((r) => ({ ...r, cells: keep.map((i) => r.cells[i]!) })),
      },
    ],
    landscape: true,
  };
}

// ── Libro diario ──────────────────────────────────────────────────────────

export function dailyBookDoc(
  book: DailyBook,
  opts: Common & { t: Tr; desde: string; hasta: string; sourceLabel: (s: string) => string },
): ExportDoc {
  const { t } = opts;
  const base = {
    fileBase: `libro-diario-${book.mode}-${opts.desde}-a-${opts.hasta}`,
    title: t("dbTitle"),
    period: opts.period,
    filters: opts.filters ?? [],
    landscape: true,
  };
  if (book.mode === "resumido") {
    const rows: ExportRow[] = book.days.flatMap((d) => [
      ...d.rows.map((r) => ({ cells: [date(d.date), text(r.accountCode), text(r.accountName), money(r.debitCents), money(r.creditCents)] })),
      { kind: "subtotal" as const, cells: [date(d.date), text(""), text(""), money(d.debitCents), money(d.creditCents)] },
    ]);
    if (rows.length) rows.push({ kind: "total", cells: [date(null), text(""), text(opts.totalLabel), money(book.stats.debitCents), money(book.stats.creditCents)] });
    return {
      ...base,
      landscape: false,
      sections: [
        {
          title: t("dbTitle"),
          columns: [col(t("colDate"), "date"), col(t("colAccount"), "text"), col(t("colName"), "text"), col(t("colDebits"), "money"), col(t("colCredits"), "money")],
          rows,
        },
      ],
    };
  }
  const rows: ExportRow[] = book.entries.flatMap((e) => {
    const head = [date(e.date.slice(0, 10)), text(formatVoucherNumber(e.voucherNumber) || t("unnumbered")), text(opts.sourceLabel(e.source))];
    return [
      ...e.lines.map((l) => ({
        cells: [...head, text([e.voided ? t("voided") : null, l.memo ?? e.memo].filter(Boolean).join(" · ")), text(l.accountCode), text(l.accountName), money(l.debitCents), money(l.creditCents)],
      })),
      { kind: "subtotal" as const, cells: [...head, text(""), text(""), text(""), money(e.debitCents), money(e.creditCents)] },
    ];
  });
  if (rows.length) rows.push({ kind: "total", cells: [date(null), text(""), text(""), text(""), text(""), text(opts.totalLabel), money(book.stats.debitCents), money(book.stats.creditCents)] });
  return {
    ...base,
    sections: [
      {
        title: t("dbTitle"),
        columns: [
          col(t("colDate"), "date"),
          col(t("colVoucher"), "text"),
          col(t("colSource"), "text"),
          col(t("colDescription"), "text"),
          col(t("colAccount"), "text"),
          col(t("colAccountName"), "text"),
          col(t("colDebit"), "money"),
          col(t("colCredit"), "money"),
        ],
        labelColumn: 3,
        rows,
      },
    ],
  };
}

// ── Cartera ───────────────────────────────────────────────────────────────

export type CarteraSideInput = {
  receivables: boolean;
  partners: readonly PartnerSummary[];
  totalCents: number;
};

/** Uno o los dos lados (por cobrar / por pagar), cada uno en su hoja. */
export function carteraDoc(
  sides: readonly CarteraSideInput[],
  opts: Common & {
    t: Tr;
    asOf: string;
    /** Fecha de corte ya formateada, SIN rótulo («30/11/2026»): va dentro de la nota «Cartera al {date}». */
    asOfText: string;
    partnerLabel: (p: PartnerSummary) => string;
    bucketLabel: (b: AgingBucket) => string;
  },
): ExportDoc {
  const { t } = opts;
  // Sin lados (por cobrar pedido con la cartera de clientes apagada): la hoja
  // de clientes con sus encabezados y «sin datos», nunca un libro sin hojas.
  const list: readonly CarteraSideInput[] = sides.length ? sides : [{ receivables: true, partners: [], totalCents: 0 }];
  const only = list.length === 1 ? list[0]! : null;
  return {
    fileBase: `${only ? (only.receivables ? "cartera-clientes" : "cartera-proveedores") : "cartera"}-${opts.asOf}`,
    title: t("printTitle"),
    period: opts.period,
    filters: opts.filters ?? [],
    sections: list.map((side) => ({
      title: side.receivables ? t("sectionCxc") : t("sectionCxp"),
      note: t("csvNote", { date: opts.asOfText }),
      columns: [
        col(t("colPartner"), "text"),
        col(t("colTaxId"), "text"),
        col(t("colDocs"), "int"),
        col(t("colOldestDue"), "date"),
        col(t("colAging"), "text"),
        col(t("colBalance"), "money"),
      ],
      rows: [
        ...side.partners.map((p) => ({
          cells: [text(opts.partnerLabel(p)), text(p.partnerTaxId), int(p.docs), date(p.oldestDue), text(opts.bucketLabel(p.worstBucket)), money(p.outstandingCents)],
        })),
        // Sin terceros con saldo no hay total: la hoja dice «sin datos» bajo sus encabezados.
        ...(side.partners.length
          ? [{ kind: "total" as const, cells: [text(opts.totalLabel), text(""), int(null), date(null), text(""), money(side.totalCents)] }]
          : []),
      ],
    })),
    landscape: false,
  };
}

// ── Impuestos detallados ─────────────────────────────────────────────────

/**
 * Filas del detalle de impuestos (las mismas del reporte: sección, fecha,
 * documento, NIT, tercero, impuesto o concepto, tarifa, base, valor y hora
 * —que se muestra junto a la fecha—), una
 * sección por bloque con su total; tarifa como texto («19 %»).
 */
export function taxesDetailDoc(
  rows: readonly (string | number | null)[][],
  opts: Common & {
    t: Tr;
    tRep: Tr;
    desde: string;
    hasta: string;
    /** Bloques en su orden; salen todos, también vacíos (encabezados + «sin datos»). */
    sectionTitles?: readonly string[];
    /** Encabezado de la columna Hora (cobro / recepción, junto a la fecha). */
    timeHeader: string;
  },
): ExportDoc {
  const { t, tRep } = opts;
  const order: string[] = [...(opts.sectionTitles ?? [])];
  const bySection = new Map<string, (string | number | null)[][]>(order.map((title) => [title, []]));
  for (const r of rows) {
    const key = String(r[0] ?? "");
    if (!bySection.has(key)) {
      bySection.set(key, []);
      order.push(key);
    }
    bySection.get(key)!.push(r);
  }
  const columns = [
    col(tRep("colDate"), "date"),
    col(opts.timeHeader, "text"),
    col(t("colDocument"), "text"),
    col(t("colNit"), "text"),
    col(t("colParty"), "text"),
    col(t("colTaxOrConcept"), "text"),
    col(t("colRate"), "text"),
    col(t("colBase"), "money"),
    col(t("colValue"), "money"),
  ];
  const num = (v: string | number | null | undefined) => (typeof v === "number" ? v : null);
  return {
    fileBase: `impuestos-detallados-${opts.desde}-a-${opts.hasta}`,
    title: t("detailTitle"),
    period: opts.period,
    filters: opts.filters ?? [],
    landscape: true,
    sections: order.map((title) => {
      const list = bySection.get(title)!;
      return {
        title,
        labelColumn: 4,
        columns,
        rows: [
          ...list.map((r) => ({
            cells: [date(r[1] ? String(r[1]) : null), text(r[9] == null ? "" : String(r[9])), text(String(r[2] ?? "")), text(String(r[3] ?? "")), text(String(r[4] ?? "")), text(String(r[5] ?? "")), text(String(r[6] ?? "")), money(num(r[7])), money(num(r[8]))],
          })),
          // Sin filas no hay total: el bloque dice «sin datos» bajo sus encabezados.
          ...(list.length
            ? [
                {
                  kind: "total" as const,
                  cells: [date(null), text(""), text(opts.totalLabel), text(""), text(""), text(""), text(""), money(list.reduce((s2, r) => s2 + (num(r[7]) ?? 0), 0)), money(list.reduce((s2, r) => s2 + (num(r[8]) ?? 0), 0))],
                },
              ]
            : []),
        ],
      };
    }),
  };
}
