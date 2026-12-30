import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { POST as recordFiling } from "../src/app/api/operator/accounting/declaraciones/route";
import { monthRange } from "../src/lib/erp/accounting";
import { createPurchaseOrder, receivePurchaseOrder } from "../src/lib/erp/purchasing";
import { generateJournalForMonth } from "../src/lib/erp/posting";
import { practicedView } from "../src/lib/erp/reports/practicedView";
import { db } from "../src/lib/db";
import { accountingMonthRange } from "../src/lib/erp/accountingData";
import { loadExogenaInputs } from "../src/lib/erp/exogena/queries";
import { loadTaxDeclaration } from "../src/lib/erp/fiscal";
import { reverseEntry } from "../src/lib/erp/journalManual";
import { loadTaxesDetailReport, loadTaxesReport } from "../src/lib/erp/reports/taxesReport";
import { loadTaxesDrillBase } from "../src/lib/erp/reports/taxesDrillReport";
import { practicedKinds } from "../src/lib/erp/reports/practicedRetentions";
import { deleteBordersTenant, seedBordersTenant } from "./taxes-period-fixture";
import { november, seedPracticed, supplierName } from "./practiced-fixture";

vi.mock("../src/lib/events", () => ({ publishOrderEvent: vi.fn() }));
const scope = vi.hoisted(() => ({ restaurantId: "" }));
vi.mock("../src/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("../src/lib/erp/access", () => ({
  getErpContext: async () => ({ restaurantId: scope.restaurantId, userId: null }),
  isDenied: () => false,
}));
let restaurantId: string;
beforeAll(async () => { restaurantId = (await seedPracticed()).restaurantId; }, 120_000);
afterAll(async () => {
  if (restaurantId) await deleteBordersTenant(restaurantId);
  await db.$disconnect();
});

it("Declaraciones: pagar 18.000 de octubre deja retenidos 25.000 en noviembre y movimiento de 7.000", async () => {
  const { id } = await db.restaurant.create({ data: {
    name: "Comedor del Río", slug: "pago-" + randomUUID(), country: "CO", enabledModules: ["accounting", "purchasing"],
  } });
  scope.restaurantId = id;
  try {
    const supplier = await db.supplier.create({ data: { restaurantId: id, name: "Molinos La Cumbre", taxId: "901222555-9" } });
    const ingredient = await db.ingredient.create({ data: { restaurantId: id, name: "Harina", measureKind: "mass" } });
    for (const [month, costCents, retefuenteCents] of [["2026-10", 720_000_00, 18_000_00], ["2026-11", 1_000_000_00, 25_000_00]] as const) {
      const po = await db.$transaction((tx) => createPurchaseOrder(tx, {
        restaurantId: id, supplierId: supplier.id, lines: [{ ingredientId: ingredient.id, qtyBase: 1000, expectedCostCents: costCents, taxPct: 0 }],
      }));
      await db.$transaction((tx) => receivePurchaseOrder(tx, {
        restaurantId: id, purchaseOrderId: po.id, ivaDeductible: true,
        lines: [{ itemId: po.items[0]!.id, qtyBase: 1000, costCents }],
        retentions: { retefuenteCents, reteIvaCents: 0, reteIcaCents: 0 },
      }));
      await db.purchaseOrder.update({ where: { id: po.id }, data: { receivedAt: new Date(month + "-06T16:00:00Z") } });
      await generateJournalForMonth(id, month, monthRange(month)!, { now: new Date("2027-01-15T15:00:00Z") });
    }
    const result = await recordFiling(new Request("http://localhost/api/operator/accounting/declaraciones", {
      method: "POST", body: JSON.stringify({ form: "retefuente", period: "2026-10", paidDate: "2026-11-12", declaredCents: 18_000_00 }),
    }));
    expect(result.status).toBe(201);
    const { practiced } = await loadTaxesDetailReport(id, november, true);
    const card = await loadTaxDeclaration(id, (await accountingMonthRange(id, "2026-11"))!);
    const v = practicedView(practiced.retefuente, { search: "", sort: null }, "es", (r) => r.accountName);
    expect(card.retefuenteCents).toBe(25_000_00);
    expect(practiced.retefuente.bookCents).toBe(7_000_00);
    expect(v.total.valorCents).toBe(card.retefuenteCents);
    expect(v.subtotals).toMatchObject([{ valorCents: 25_000_00, baseCents: 1_000_000_00 }]);
    expect(v.movements).toMatchObject([{ source: "taxpay", valorCents: -18_000_00 }]);
    expect(v.comparison).toEqual({ retTotal: 25_000_00, retOther: -18_000_00, retBook: 7_000_00, retDocs: 25_000_00, retDocDiff: 0 });
  } finally {
    await deleteBordersTenant(id);
  }
});

it("motor real: cada familia cuadra al centavo contra SQL, tarjeta, cruce, despliegue y exógena", async () => {
  const exogena = await loadExogenaInputs(restaurantId, 2026);
  const report = await loadTaxesReport(restaurantId, november);
  const drill = await loadTaxesDrillBase(restaurantId, november);
  const card = await loadTaxDeclaration(restaurantId, (await accountingMonthRange(restaurantId, "2026-11"))!);
  const { practiced, stats } = await loadTaxesDetailReport(restaurantId, november);
  expect(card).toMatchObject({ retefuenteCents: 15700000, reteIvaCents: 9234000, reteIcaCents: 513360 });
  expect(practiced).toEqual(drill.practiced);
  const net = { retefuente: 16950050, reteiva: 9234000, reteica: 513360 };
  for (const [index, family] of practicedKinds.entries()) {
    const lines = await db.journalLine.findMany({ where: {
      entry: { restaurantId, date: { gte: new Date(november.desde), lt: new Date("2026-12-01") } },
      accountCode: { startsWith: ["2365", "2367", "2368"][index]! },
    } });
    const sql = lines.reduce((s, l) => s + Number(l.creditCents - l.debitCents), 0);
    expect(sql).toBe(net[family]);
    const section = practiced[family];
    expect(section.pending).toEqual([]);
    const held = section.rows.reduce((s, r) => s + r.valorCents, 0);
    expect(held).toBe([card.retefuenteCents, card.reteIvaCents, card.reteIcaCents][index]);
    expect(held + section.movements.reduce((s, r) => s + r.valorCents, 0)).toBe(sql);
    expect(section.bookCents).toBe(sql);
    expect(report.cross.find((r) => r.key === family)).toMatchObject({ bookCents: sql, referenceCents: section.docCents });
    expect(drill.drill.taxes.find((r) => r.key === family)).toMatchObject({ bookCents: sql, docCents: section.docCents });
  }
  expect(stats.retencionesPracticadasCents).toBe(net.retefuente + net.reteiva + net.reteica);
  expect(await loadExogenaInputs(restaurantId, 2026)).toEqual(exogena);
});

it("varios documentos y conceptos comparten asiento. Recepciones parciales se cuentan una sola vez", async () => {
  const { practiced: p } = await loadTaxesDetailReport(restaurantId, november);
  const rows = p.retefuente.rows;
  expect(rows.filter((r) => r.document === "FAC-00452")).toHaveLength(2);
  expect(rows.find((r) => r.document === "G-0025")).toMatchObject({ party: null, internal: true, valorCents: 1200000 });
  const deliveries = rows.filter(r => r.party === "Molino del Sur");
  expect(deliveries).toHaveLength(2);
  for (const row of deliveries) expect(row).toMatchObject({
    nit: null, dateIso: expect.stringMatching(/^2026-11-30/), document: "OC-0004", internal: true,
    baseCents: 100000000, rate: 0.025, calculated: true, valorCents: 2500000,
  });
  expect(new Set(deliveries.map(r => r.key)).size).toBe(2);
  expect(new Set(rows.filter((r) => r.source === "purchase").map((r) => r.entryId)).size).toBe(1);
  expect(p.reteiva.rows.filter(r => r.party === "Molino del Sur").map(r => [r.rate, r.baseCents, r.valorCents]))
    .toEqual([[0.15, 19000000, 2850000], [0.15, 19000000, 2850000]]);
  expect(p.reteica.rows[0]!.rate).toBeCloseTo(0.00414, 8);
  const adjustments = p.retefuente.movements;
  expect(adjustments.filter((r) => r.voided)).toHaveLength(1);
  expect(adjustments.filter((r) => r.reversal)).toMatchObject([{ valorCents: -1500000, source: "manual" }]);
  // La nota estándar y su anulación sólo tocan IVA, no 2365.
  expect([...rows, ...adjustments].some((r) => r.source.startsWith("supplier_credit"))).toBe(false);
  expect(rows).toHaveLength(7);
  expect(adjustments).toHaveLength(3);
  const other = await loadTaxesDetailReport("missing-" + restaurantId, november);
  expect(other.practiced.retefuente.rows).toEqual([]);
});

it("aislamiento real entre dos comercios, aun si se cruzó el ID de proveedor en una importación", async () => {
  const other = await seedBordersTenant({ name: "Comercio independiente" });
  const own = await db.supplier.findFirstOrThrow({ where: { restaurantId, name: supplierName } });
  const purchase = await db.purchaseOrder.findFirstOrThrow({ where: { restaurantId, number: 4 } });
  try {
    const foreign = await db.supplier.create({ data: { restaurantId: other.restaurantId, name: "Proveedor ajeno", taxId: "999777555" } });
    const isolated = await loadTaxesDetailReport(other.restaurantId, november, true);
    expect(isolated.practiced.retefuente.rows.some((r) => r.party === supplierName || r.nit === "001.802.345-6")).toBe(false);
    await db.expense.updateMany({ where: { restaurantId, number: 24 }, data: { supplierId: foreign.id } });
    await db.purchaseOrder.update({ where: { id: purchase.id }, data: { supplierId: foreign.id } });
    const { practiced } = await loadTaxesDetailReport(restaurantId, november, true);
    expect(practiced.retefuente.rows.some((r) => r.party === foreign.name || r.nit === foreign.taxId)).toBe(false);
    expect(practiced.retefuente.bookCents).toBe(16950050);
  } finally {
    await db.expense.updateMany({ where: { restaurantId, number: 24 }, data: { supplierId: own.id } });
    await db.purchaseOrder.update({ where: { id: purchase.id }, data: { supplierId: purchase.supplierId } });
    await deleteBordersTenant(other.restaurantId);
  }
});

it("cabecera en cero y conceptos contabilizados: conserva el movimiento y señala el gasto", async () => {
  const where = { restaurantId, number: 25 };
  await db.expense.updateMany({ where, data: { retefuenteCents: 0 } });
  try {
    const { practiced } = await loadTaxesDetailReport(restaurantId, november);
    expect(practiced.retefuente.docCents).toBe(14500000);
    expect(practiced.retefuente.bookCents).toBe(16950050);
    expect(practiced.retefuente.pending).toEqual([]);
    expect(practiced.retefuente.rows.filter((r) => r.headerMismatch)).toMatchObject([
      { document: "G-0025", valorCents: 1200000 },
    ]);
  } finally {
    await db.expense.updateMany({ where, data: { retefuenteCents: 1200000 } });
  }
});

it("reversa automática en diciembre de gasto de noviembre: recupera la foto sin volver a sumarla", async () => {
  await db.accountingConfig.update({ where: { restaurantId }, data: { closedThrough: "2026-11" } });
  const original = await db.journalEntry.findFirstOrThrow({ where: { restaurantId, source: "expense", date: {
    gte: new Date("2026-11-06"), lt: new Date("2026-11-07"),
  } } });
  const result = await reverseEntry({ restaurantId, actorId: null, entryId: original.id });
  expect(result.ok).toBe(true);
  const { practiced: p } = await loadTaxesDetailReport(restaurantId, { desde: "2026-12-01", hasta: "2026-12-31" });
  expect(p.retefuente.docCents).toBe(0);
  expect(p.retefuente.bookCents).toBe(-8800000);
  expect(p.retefuente.rows.filter((r) => r.party === supplierName)).toHaveLength(2);
  expect(p.retefuente.pending).toEqual([]);
  expect(p.reteica.rows).toMatchObject([{ reversal: true, baseCents: -124000000, valorCents: -513360 }]);
});

it("reversa de compras de un mes cerrado: recupera las dos órdenes del día de negocio anterior", async () => {
  await db.accountingConfig.update({ where: { restaurantId }, data: { closedThrough: "2026-11" } });
  const purchase = await db.journalEntry.findFirstOrThrow({ where: { restaurantId, source: "purchase", date: {
    gte: new Date("2026-11-30"), lt: new Date("2026-12-01"),
  } } });
  expect((await reverseEntry({ restaurantId, actorId: null, entryId: purchase.id })).ok).toBe(true);
  const { practiced: p } = await loadTaxesDetailReport(restaurantId, { desde: "2026-12-01", hasta: "2026-12-31" });
  const returns = p.retefuente.rows.filter((r) => r.entryId !== null && r.document?.match(/^(FV-702|OC-0004)$/));
  expect(returns).toHaveLength(3);
  expect(returns.find(r => r.document === "FV-702")).toMatchObject({ baseCents: -60000000, valorCents: -1500000, reversal: true });
  expect(returns.filter(r => r.document === "OC-0004").map(r => [r.baseCents, r.valorCents, r.reversal]))
    .toEqual([[-100000000, -2500000, true], [-100000000, -2500000, true]]);
  expect(p.retefuente.docCents).toBe(0);
});

it("regenerar el mes reabierto deja visibles y señaladas las reversas sin original", async () => {
  const { restaurantId: id } = await seedPracticed();
  try {
    await db.accountingConfig.update({ where: { restaurantId: id }, data: { closedThrough: "2026-11" } });
    const originals = await db.journalEntry.findMany({ where: { restaurantId: id, source: { in: ["expense", "purchase"] },
      date: { gte: new Date("2026-11-30"), lt: new Date("2026-12-01") } } });
    expect(originals).toHaveLength(2);
    for (const entry of originals) expect((await reverseEntry({ restaurantId: id, actorId: null, entryId: entry.id })).ok).toBe(true);
    await db.accountingConfig.update({ where: { restaurantId: id }, data: { closedThrough: null } });
    await generateJournalForMonth(id, "2026-11", monthRange("2026-11")!, { now: new Date("2027-01-15T15:00:00Z") });
    const { practiced } = await loadTaxesDetailReport(id, { desde: "2026-12-01", hasta: "2026-12-31" });
    const view = practicedView(practiced.retefuente, { search: "", sort: null }, "es", () => "");
    expect(view.movements.filter(r => r.mismatch && r.reversal)).toHaveLength(2);
    expect(view.comparison).toMatchObject({ retUnresolved: -6900000 });
    expect(view.notes).toContain("retUnresolvedHint");
  } finally {
    await deleteBordersTenant(id);
  }
});
