import { describe, expect, it } from "vitest";
import { matchesPurchaseRetentions } from "../purchaseRetentions";
import { numericCents } from "../ledgerCents";
import { buildPracticedReport } from "./practicedRetentions";
import { practicedLabels, practicedView } from "./practicedView";
import { practicedReport } from "./practicedReport";
import { practicedExport } from "./practicedExport";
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
const t = (k: string) => k;
const purchase: PurchaseTaxInput = {
  purchaseId: "p", supplierName: "Beta", supplierTaxId: null, document: "OC-0007", internalNumber: true,
  dateIso: "2026-12-01T09:59:59Z", lines: [{ netCents: 280_000_00, taxPct: 19, taxCents: 53_200_00, nonDeductibleTaxCents: 0 }],
  incCents: 0, retefuenteCents: 7_000_00, reteIvaCents: 7_980_00, reteIcaCents: 0,
};

describe("Retenciones por proveedor", () => {
  it("rechaza toda la foto si un tipo no cuadra, aunque otro sí coincida", () => {
    const saved = { id: "f", name: "Compra", kind: "retefuente", rateBps: 250, baseCents: 28000000, amountCents: 700000 };
    const vat = { ...saved, id: "i", name: "IVA", kind: "reteiva", rateBps: 1500, baseCents: 5320000, amountCents: 798000 };
    const group = (amountCents: number) => buildPracticedReport({
      purchases: [{ ...purchase, retentions: [saved, { ...vat, amountCents }] }], expenses: [],
    }, [{ ...line, source: "purchase" }], 5).retefuente;
    expect(group(798000).rows).toMatchObject([{ conceptName: "Compra", calculated: false, rate: 0.025 }]);
    expect(group(798001).rows).toMatchObject([{ conceptName: null, calculated: true, rate: 0.025 }]);
    expect(group(797999).rows).toMatchObject([{ conceptName: null, calculated: true, rate: 0.025 }]);
  });

  it("ni una diferencia sólo en reteICA ni una línea en cero acreditan una foto completa", () => {
    const header = { ...purchase, reteIvaCents: 0, reteIcaCents: 9800 };
    const rows = [{ kind: "retefuente", amountCents: 700000 }, { kind: "reteica", amountCents: 9800 }];
    expect(matchesPurchaseRetentions(header, rows)).toBe(true);
    expect(matchesPurchaseRetentions({ ...header, reteIcaCents: 9801 }, rows)).toBe(false);
    expect(matchesPurchaseRetentions(header, [...rows, { kind: "reteiva", amountCents: 0 }])).toBe(false);
  });

  it("enlaza la compra por la cuenta del motor aunque la foto traiga una cuenta distinta", () => {
    const saved = { id: "f", name: "Servicios", kind: "retefuente", rateBps: 250, baseCents: 28000000,
      amountCents: 700000, accountCode: "236540" };
    const s = buildPracticedReport({ expenses: [], purchases: [{ ...purchase, reteIvaCents: 0, retentions: [saved] }] },
      [{ ...line, source: "purchase" }], 5).retefuente;
    expect(s.pending).toEqual([]);
    expect(s.rows).toMatchObject([{ conceptName: "Servicios", accountCode: "236505", mismatch: false }]);
  });

  it("conserva tarifas y separa dos conceptos de una misma compra incluso al reversar", () => {
    const rows = [
      { id: "m", name: null, kind: "retefuente", rateBps: null, baseCents: 20000000, amountCents: 400000 },
      { id: "c", name: "Compras", kind: "retefuente", rateBps: 250, baseCents: 8000000, amountCents: 300000 },
    ];
    const s = buildPracticedReport({ expenses: [], purchases: [{ ...purchase, retentions: rows, reteIvaCents: 0 }] },
      [{ ...line, source: "purchase" }, { ...line, source: "manual", reversal: { day: "2026-11-30", source: "purchase" },
        entryId: "v", valueCents: -700000 }], 5).retefuente;
    expect(s.rows.map(r => [r.conceptName, r.calculated, r.rate, r.valorCents])).toEqual([
      [null, true, 0.02, 400000], ["Compras", false, 0.025, 300000],
      [null, true, 0.02, -400000], ["Compras", false, 0.025, -300000],
    ]);
    const labels = practicedLabels(t, t, t);
    expect(labels.origin(s.rows[1]!)).not.toContain("retAdjusted");
    const exported = practicedExport(s, "es", t, t, t);
    const adjusted = exported.rows.find(r => r.cells[7]?.k === "money" && r.cells[7].cents === 300000)!;
    expect(adjusted.cells[8]).toMatchObject({ k: "text", v: "retAdjusted" });
    const v = practicedView(s, { search: "", sort: null }, "es", labels.concept);
    expect(v.subtotals.find(r => r.label === "Compras")).toMatchObject({ valorCents: 0, baseCents: 0 });
  });

  it("una reversa huérfana queda por revisar en fila, franja y exportación aun con filtro", () => {
    const orphan = { ...line, source: "manual", reversal: { day: null, source: null }, valueCents: -400000 };
    const s = buildPracticedReport({ expenses: [], purchases: [] }, [orphan], 5).retefuente;
    expect(s.movements).toMatchObject([{ mismatch: true, reversal: true }]);
    expect(practicedLabels(t, t, t).movementOrigin(s.movements[0]!)).toContain("retReview");
    const filter = { search: "sin coincidencias", sort: null };
    const v = practicedView(s, filter, "es", () => "");
    expect(v.comparison).toMatchObject({ retBook: -400000, retUnresolved: -400000 });
    expect(v.notes).toContain("retUnresolvedHint");
    const table = practicedExport(s, "es", t, t, t, filter).additionalTables!.at(-1)!;
    expect(table.note).toContain("retUnresolvedHint");
    expect(table.rows[0]!.cells.at(-1)).toMatchObject({ cents: -400000 });
  });

  it("un centavo documental de más impide atribuir el asiento aunque cubra todo el movimiento", () => {
    const s = buildPracticedReport(docs, [{ ...line, valueCents: 6_999_99 }], 5).retefuente;
    expect(s.rows).toMatchObject([{ document: null, valorCents: 6_999_99, mismatch: true }]);
    expect(s.pending).toHaveLength(2);
    const v = practicedView(s, { search: "", sort: null }, "es", () => "Cuenta");
    expect(v.comparison.retDocDiff).toBe(-1);
    expect(v.notes).toContain("retDifferenceHint");
  });

  it("practicedReport resuelve la cuenta madre antes de vincular el comprobante diario", async () => {
    const s = await practicedReport("tenant", { desde: "2026-11-01", hasta: "2026-11-30" },
      docs, [{ ...line, accountCode: "23650505" }], 5, [
        { code: "236505", active: true, postable: false },
        { code: "23650505", active: true, postable: true },
      ]);
    expect(s.retefuente.pending).toEqual([]);
    expect(s.retefuente.rows.map((r) => r.document)).toEqual(["FV-53", "FV-53"]);
  });

  it("el exportable distingue porcentajes calculados y guardados conservando su valor numérico", () => {
    const s = buildPracticedReport({ ...docs, purchases: [purchase] },
      [line, { ...line, source: "purchase", entryId: "p" }], 5).retefuente;
    const rows = practicedExport(s, "es", t, t, t).rows;
    const rates = rows.map((r) => r.cells[6]).filter((c) => c?.k === "pct");
    expect(rates).toEqual(expect.arrayContaining([
      expect.objectContaining({ v: 0.025, approximate: true }),
      expect.objectContaining({ v: 0.04, approximate: false }),
    ]));
  });

  it("un documento existente sin número se distingue de un asiento sin documento", () => {
    const labels = practicedLabels(t, t, t);
    const r = buildPracticedReport(docs, [line], 5).retefuente.rows[0]!;
    expect(labels.document({ ...r, document: null })).toBe("retNoNumber");
    expect(labels.document({ ...r, document: null, href: null })).toBe("retNoDoc");
  });

  it("pago de octubre y compra de noviembre no comparten subtotal aunque muevan la misma cuenta", () => {
    const s = buildPracticedReport({ purchases: [{ ...purchase, retefuenteCents: 25_000_00 }], expenses: [] }, [
      { ...line, source: "purchase", valueCents: 25_000_00 },
      { ...line, source: "taxpay", valueCents: -18_000_00, entryId: "tax", key: "tax" },
    ], 5).retefuente;
    const v = practicedView(s, { search: "", sort: null }, "es", (r) => r.accountName);
    expect(v.total.valorCents).toBe(25_000_00);
    expect(v.subtotals).toMatchObject([{ valorCents: 25_000_00 }]);
    expect(v.movementTotal).toBe(-18_000_00);
    expect(v.comparison).toEqual({ retTotal: 25_000_00, retOther: -18_000_00, retBook: 7_000_00, retDocs: 25_000_00, retDocDiff: 0 });
    expect(v.notes).not.toContain("retDifferenceHint");
  });

  it("movimientos solos, búsqueda de tercero y búsqueda sin resultados conservan el período", () => {
    const s = buildPracticedReport({ purchases: [], expenses: [] }, [
      { ...line, source: "manual", party: "Taller", nit: "012.345-6" },
      { ...line, source: "taxpay", entryId: "tax", valueCents: -100 },
    ], 5).retefuente;
    for (const search of ["Taller", "012345", "ausente"]) {
      const filter = { search, sort: null };
      const v = practicedView(s, filter, "es", (r) => r.accountName);
      expect(v.rows).toHaveLength(0);
      expect(v.movements).toHaveLength(search === "ausente" ? 0 : 1);
      expect(v.comparison.retOther).toBe(6_999_00);
      const sheet = practicedExport(s, "es", t, t, t, filter);
      expect(JSON.stringify(sheet)).not.toContain("retFiltered");
      if (search === "ausente") expect(JSON.stringify(sheet)).toContain("retNoResults");
    }
  });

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
      expect(l.source === "manual" ? s.movements : s.rows)
        .toMatchObject([{ document: null, baseCents: null, rate: null, valorCents: l.valueCents }]);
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

  it("una reversa de compra sin documento sigue en lo retenido y una reversa de pago sigue en otros", () => {
    const reverse = { ...line, source: "manual", reversal: { source: "purchase", day: "2026-10-31" }, valueCents: -90000 };
    const s = buildPracticedReport({ purchases: [], expenses: [] }, [
      reverse,
      { ...reverse, key: "b", entryId: "other", reversal: { source: "taxpay", day: "2026-10-31" }, valueCents: 90000 },
    ], 5).retefuente;
    expect(s.rows).toMatchObject([{ source: "purchase", valorCents: -90000, mismatch: true, reversal: true, document: null }]);
    expect(s.movements).toMatchObject([{ source: "taxpay", valorCents: 90000, reversal: true }]);
    expect(s.bookCents).toBe(0);
  });

  it("nota, pago y anticipo sólo si mueven la cuenta, sin base ni tarifa inventadas", () => {
    const ledger = ["supplier_credit_note", "supplier_credit_note_void", "taxpay", "supplier_credit_apply", "opening", "other"]
      .map((source, i) => ({ ...line, source, valueCents: i === 1 ? 100 : -100 }));
    const s = buildPracticedReport({ purchases: [], expenses: [] }, ledger, 5);
    expect(s.retefuente.bookCents).toBe(-400);
    expect(s.retefuente.movements.every((r) => r.rate === null && r.baseCents === null)).toBe(true);
    expect(s.retefuente.movements).toHaveLength(6);
    expect(s.retefuente.rows).toHaveLength(0);
  });

  it("por NIT o proveedor, subtotales y conciliación del período independiente de la búsqueda", () => {
    const s = buildPracticedReport({ purchases: [purchase], expenses: [expense] }, [
      line, { ...line, entryId: "p", source: "purchase" }, { ...line, source: "manual", entryId: "m", valueCents: -1 },
    ], 5).retefuente;
    for (const search of ["001234", "alAMO"]) {
      const v = practicedView(s, { search, sort: { column: "concept", dir: "asc" } }, "es", (r) => r.conceptName ?? "");
      expect(v.rows.map((r) => r.conceptName)).toEqual(["Obras", "Servicios"]);
      expect(v.total).toEqual({ baseCents: 200_000_00, valorCents: 7_000_00 });
      expect(v.comparison).toEqual({ retTotal: 14_000_00, retOther: -1, retBook: 13_999_99, retDocs: 14_000_00, retDocDiff: 0 });
    }
  });

  it("lecturas mixtas de gastos: sólo centavos seguros antes de JSON", () => {
    expect(numericCents({ retentions: [{ baseCents: BigInt(5_000_000_000), amountCents: 100 }] }))
      .toEqual({ retentions: [{ baseCents: 5_000_000_000, amountCents: 100 }] });
    expect(() => numericCents({ amountCents: BigInt(Number.MAX_SAFE_INTEGER) + BigInt(1) })).toThrow(RangeError);
  });
});
