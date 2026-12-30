import { describe, expect, it } from "vitest";
import { numericCents } from "../ledgerCents";
import { buildPracticedReport } from "./practicedRetentions";
import { practicedView } from "./practicedView";
import type { LedgerFact } from "./taxesDrill";
import type { ExpenseTaxInput, PurchaseTaxInput } from "./taxesDocuments";

const line: LedgerFact = {
  key: "l", entryId: "j", source: "expense", tax: "retefuente", family: "retefuente", accountCode: "236505",
  accountName: "Retenciones", valueCents: 7_000_00, dateIso: "2026-11-30T05:00:00Z",
  voucher: "#000023", party: null, nit: null, memo: null, voided: false,
};
const expense: ExpenseTaxInput = {
  dateIso: "2026-11-30T17:00:00Z", supplierName: "Álamo", supplierTaxId: "001.234-0", expenseId: "g",
  document: "G-0009 · FV-53", supplierDocument: "FV-53", internalNumber: "G-0009", category: "Servicios",
  documentType: "e_invoice", href: "/g", baseCents: 200_000_00, ivaPct: 0, ivaCents: 0, incCents: 0,
  nonDeductibleIvaCents: 0, retefuenteCents: 7_000_00, reteIvaCents: 0, reteIcaCents: 0,
  retentions: [
    { kind: "retefuente", name: "Servicios", accountCode: "236505", rateBps: 400, baseCents: 100_000_00, amountCents: 4_000_00 },
    { kind: "retefuente", name: "Obras", accountCode: "236505", rateBps: 300, baseCents: 100_000_00, amountCents: 3_000_00 },
  ],
};
const docs = { purchases: [], expenses: [expense] };
const purchase: PurchaseTaxInput = {
  purchaseId: "p", supplierName: "Beta", supplierTaxId: null, document: "OC-0007", internalNumber: true,
  dateIso: "2026-12-01T09:59:59Z", lines: [{ netCents: 280_000_00, taxPct: 19, taxCents: 53_200_00, nonDeductibleTaxCents: 0 }],
  incCents: 0, retefuenteCents: 7_000_00, reteIvaCents: 7_980_00, reteIcaCents: 0,
};

describe("Retenciones por proveedor", () => {
  it("expande una línea diaria en conceptos sin asignar la base total del gasto a cada fila", () => {
    const { retefuente: s } = buildPracticedReport(docs, [line], 5);
    expect(s.pending).toEqual([]);
    expect(s.rows).toMatchObject([
      { document: "FV-53", conceptName: "Servicios", baseCents: 100_000_00, rate: 0.04, calculated: false },
      { document: "FV-53", conceptName: "Obras", baseCents: 100_000_00, rate: 0.03, calculated: false },
    ]);
    expect(s.rows.reduce((n, r) => n + r.valorCents, 0)).toBe(s.bookCents);
  });

  it("cuenta auxiliar y cabecera distinta: conserva las líneas guardadas y marca la discrepancia", () => {
    const s = buildPracticedReport({ purchases: [], expenses: [{ ...expense, retefuenteCents: 7_000_01 }] },
      [{ ...line, accountCode: "23650505" }], 5, undefined, (code) => code + "05").retefuente;
    expect(s.rows.map((r) => [r.accountCode, r.headerMismatch, r.valorCents])).toEqual([
      ["23650505", true, 4_000_00], ["23650505", true, 3_000_00],
    ]);
    expect(s.docCents - s.bookCents).toBe(1);
    expect(s.pending).toEqual([]);
  });

  it("gasto sin líneas históricas: usa la base documental e identifica el porcentaje calculado", () => {
    const old = { ...expense, retentions: [], supplierDocument: null };
    const s = buildPracticedReport({ purchases: [], expenses: [old] }, [line], 5).retefuente;
    expect(s.rows).toMatchObject([{ document: "G-0009", internal: true, rate: 0.035, calculated: true, baseCents: 200_000_00 }]);
  });

  it("varias líneas del mismo asiento no multiplican documentos y varios comprobantes nunca se adivinan", () => {
    const half = { ...line, valueCents: 3_500_00 };
    const split = buildPracticedReport(docs, [half, { ...half, key: "b" }], 5);
    expect(split.retefuente.rows.map((r) => r.valorCents)).toEqual([4_000_00, 3_000_00]);
    const ambiguous = buildPracticedReport(docs, [line, { ...line, key: "b", entryId: "other" }], 5);
    expect(ambiguous.retefuente.rows.map((r) => r.document)).toEqual([null, null]);
    expect(ambiguous.retefuente.pending).toHaveLength(2);
  });

  it("un centavo, día, cuenta u origen distinto deja documentos aparte y el valor del libro intacto", () => {
    for (const change of [{ valueCents: 7_000_01 }, { dateIso: "2026-11-29" }, { accountCode: "236540" }, { source: "manual" }]) {
      const l = { ...line, ...change };
      const s = buildPracticedReport(docs, [l], 5).retefuente;
      expect(s.rows).toMatchObject([{ document: null, baseCents: null, rate: null, valorCents: l.valueCents }]);
      expect(s.pending).toHaveLength(2);
    }
    expect(buildPracticedReport(docs, [], 5).retefuente.pending).toHaveLength(2);
  });

  it("compras al borde, IVA impreso y base cero, sin atribuir una tarifa del catálogo", () => {
    const lines = [{ ...line, source: "purchase" }, {
      ...line, source: "purchase", family: "reteiva" as const, accountCode: "236705", valueCents: 7_980_00,
    }];
    const s = buildPracticedReport({ purchases: [purchase], expenses: [] }, lines, 5);
    expect(s.retefuente.rows).toMatchObject([{ baseCents: 280_000_00, rate: 0.025, internal: true, calculated: true, conceptName: null }]);
    expect(s.reteiva.rows).toMatchObject([{ baseCents: 53_200_00, rate: 0.15, calculated: true }]);
    const zero = buildPracticedReport({ purchases: [{ ...purchase, lines: [] }], expenses: [] }, lines, 5);
    expect(zero.reteiva.rows).toMatchObject([{ rate: null, baseCents: null, calculated: false }]);
  });

  it("anulación y reversa: respeta signo, proveedor y día de cada pata, incluso en otro período", () => {
    const reversal = { ...line, source: "manual", entryId: "reverse", key: "v", dateIso: "2026-12-01",
      reversal: { source: "expense", day: "2026-11-30" }, valueCents: -7_000_00 };
    const s = buildPracticedReport(docs, [{ ...line, voided: true }, reversal], 5).retefuente;
    expect(s.rows.map((r) => [r.voided, r.reversal, r.baseCents])).toEqual([
      [true, false, 100_000_00], [true, false, 100_000_00], [false, true, -100_000_00], [false, true, -100_000_00],
    ]);
    const dec = buildPracticedReport({ purchases: [], expenses: [] }, [reversal], 5, docs).retefuente;
    expect(dec.rows.map((r) => r.valorCents)).toEqual([-4_000_00, -3_000_00]);
    expect(dec.pending).toEqual([]);
    expect(dec.docCents).toBe(0);
  });

  it("nota, pago y anticipo sólo si mueven la cuenta, sin base ni tarifa inventadas", () => {
    const ledger = ["supplier_credit_note", "supplier_credit_note_void", "taxpay", "supplier_credit_apply"]
      .map((source, i) => ({ ...line, source, valueCents: i === 1 ? 100 : -100 }));
    const s = buildPracticedReport({ purchases: [], expenses: [] }, ledger, 5);
    expect(s.retefuente.bookCents).toBe(-200);
    expect(s.retefuente.rows.every((r) => r.rate === null && r.baseCents === null)).toBe(true);
    expect(s.retefuente.rows).toHaveLength(4);
  });

  it("por NIT o proveedor, subtotales y conciliación del período independiente de la búsqueda", () => {
    const s = buildPracticedReport({ purchases: [purchase], expenses: [expense] }, [
      line, { ...line, entryId: "p", source: "purchase" }, { ...line, source: "manual", entryId: "m", valueCents: -1 },
    ], 5).retefuente;
    for (const search of ["001234", "alAMO"]) {
      const v = practicedView(s, { search, sort: { column: "concept", dir: "asc" } }, "es", (r) => r.conceptName ?? "");
      expect(v.rows.map((r) => r.conceptName)).toEqual(["Obras", "Servicios"]);
      expect(v.total).toEqual({ baseCents: 200_000_00, valorCents: 7_000_00 });
      expect(v.comparison).toMatchObject({ retBookDiff: 0, retDocDiff: -1, retDetail: 13_999_99 });
    }
  });

  it("lecturas mixtas de gastos: sólo centavos seguros antes de JSON", () => {
    expect(numericCents({ retentions: [{ baseCents: BigInt(5_000_000_000), amountCents: 100 }] }))
      .toEqual({ retentions: [{ baseCents: 5_000_000_000, amountCents: 100 }] });
    expect(() => numericCents({ amountCents: BigInt(Number.MAX_SAFE_INTEGER) + BigInt(1) })).toThrow(RangeError);
  });
});
