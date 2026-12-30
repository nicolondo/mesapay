import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { createBackup, restoreSnapshot, takeSnapshot } from "../src/lib/backups";
import { POST as create } from "../src/app/api/operator/expenses/route";
import { PATCH as edit } from "../src/app/api/operator/expenses/[id]/route";
import { POST as pay } from "../src/app/api/operator/expenses/[id]/payments/route";
import { POST as voucher } from "../src/app/api/operator/supplier-payments/route";
import { loadSupplierPaymentDetail, loadSupplierPaymentList } from "../src/lib/erp/supplierPaymentQueries";
import { voidSupplierPayment } from "../src/lib/erp/supplierPaymentService";
import { loadPayablesDocs } from "../src/lib/erp/reports/carteraQueries";
import { monthRange } from "../src/lib/erp/accounting";
import { computeMonthPnl } from "../src/lib/erp/accountingData";
import { generateJournalForMonth } from "../src/lib/erp/posting";
import { loadEntriesWithLines, loadLedgerLines, loadTrialBalanceRows } from "../src/lib/erp/reports/queries";
import { loadTaxesReport } from "../src/lib/erp/reports/taxesReport";
import { loadRetentionConcepts } from "../src/lib/erp/retenciones";
import { ensureChartOfAccounts } from "../src/lib/erp/ledger";
import { loadExogenaInputs, loadExogenaReport } from "../src/lib/erp/exogena/queries";
import { loadSupportDocDraft } from "../src/lib/dian/supportDocument/source";
import { EXPENSE_MAX_CENTS } from "../src/lib/erp/expenseTax";

const scope = vi.hoisted(() => ({ restaurantId: "" }));
vi.mock("../src/lib/secureApi", () => ({ secureApi: (fn: unknown) => fn }));
vi.mock("../src/auth", () => ({ auth: async () => ({ user: { role: "operator" } }) }));
vi.mock("../src/lib/erp/access", () => ({
  getErpContext: async () => ({ restaurantId: scope.restaurantId, country: "CO", userId: null }),
  isDenied: () => false,
}));
const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(database.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(database.pathname)) {
  throw new Error("Isolated local database required");
}

const month = "2026-11";
const date = "2026-11-10T17:00:00.000Z";
const range = monthRange(month)!;
const now = new Date("2026-12-15T17:00:00Z");
const accountCode = "110505";
let restaurantId: string, supplierId: string, conceptId: string;
const request = (body: unknown, method = "POST") => new Request("http://localhost/api/operator/expenses", {
  method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const abono = (id: string, amountCents: number) => pay(request({ amountCents, accountCode, paidAt: date }), params(id));

beforeAll(async () => {
  restaurantId = scope.restaurantId = (await db.restaurant.create({
    data: { slug: randomUUID(), name: "Nómina", enabledModules: ["accounting", "purchasing"] },
  })).id;
  await ensureChartOfAccounts(restaurantId);
  supplierId = (await db.supplier.create({ data: { restaurantId, name: "Proveedor", taxId: "901944469-1" } })).id;
  conceptId = (await loadRetentionConcepts(restaurantId)).find(c => c.name.startsWith("Servicios"))!.id;
  await db.retentionConcept.update({ where: { id: conceptId }, data: { active: true } });
});

afterAll(async () => {
  if (restaurantId) {
    await db.journalEntry.deleteMany({ where: { restaurantId } });
    await db.restaurant.delete({ where: { id: restaurantId } });
  }
  await db.$disconnect();
});

it("nómina, retención, edición, dos abonos, comprobante, asientos e informes conservan cada centavo", async () => {
  const amountCents = 3_875_000_000;
  const lines = [{ subtotalCents: 2_500_000_000 }, { subtotalCents: 1_375_000_000 }];
  const created = await create(request({ date, category: "Nómina", supplierId, lines, retentions: [{ conceptId, amountCents: 155_000_000 }] }));
  expect(created.status).toBe(201);
  const { expense } = await created.json();
  const id = expense.id;
  expect(expense).toMatchObject({ amountCents, payableCents: 3_720_000_000, retentions: [{ baseCents: amountCents }] });
  const edited = await edit(request({ lines: [{ subtotalCents: 2_499_999_999 }, { subtotalCents: 1_375_000_001 }] }, "PATCH"), params(id));
  expect((await edited.json()).expense).toMatchObject({ amountCents, payableCents: 3_720_000_000 });
  const first = await abono(id, 3_000_000_000);
  expect(first.status).toBe(201);
  const result = await first.json();
  expect(result.payment.amountCents).toBe(3_000_000_000);
  expect(await loadSupplierPaymentDetail(restaurantId, result.voucher.id)).toMatchObject({
    amountCents: 3_000_000_000, docs: [{ kind: "expense", moneyCents: 3_000_000_000 }],
  });
  expect(await loadPayablesDocs(restaurantId, "2026-11-30")).toMatchObject([{ totalCents: 3_720_000_000, outstandingCents: 720_000_000 }]);
  expect((await abono(id, 720_000_001)).status).toBe(400);
  expect((await abono(id, 720_000_000)).status).toBe(201);
  expect(await db.expense.findUniqueOrThrow({ where: { id } })).toMatchObject({ paidCents: BigInt(3_720_000_000), paidAt: expect.any(Date) });
  expect(await loadPayablesDocs(restaurantId, "2026-11-30")).toEqual([]);
  expect((await loadSupplierPaymentList(restaurantId, {})).totals.paidCents).toBe(3_720_000_000);
  await generateJournalForMonth(restaurantId, month, range, { now });
  const entries = await db.journalEntry.findMany({ where: { restaurantId }, include: { lines: true } });
  for (const [source, expected] of [["expense", amountCents], ["supplier_payment", 3_720_000_000]] as const) {
    const items = entries.filter(e => e.source === source).flatMap(e => e.lines);
    for (const side of ["debitCents", "creditCents"] as const) {
      expect(items.reduce((s, l) => s + l[side], BigInt(0))).toBe(BigInt(expected));
    }
  }
  expect((await computeMonthPnl(restaurantId, range)).expensesCents).toBe(amountCents);
  const report = await loadTaxesReport(restaurantId, { desde: "2026-11-01", hasta: "2026-11-30" });
  expect(report.cross.find(r => r.key === "retefuente")).toMatchObject({ referenceCents: 155_000_000, bookCents: 155_000_000, differenceCents: 0 });
  expect((await loadExogenaInputs(restaurantId, 2026)).expenses).toMatchObject([{ amountCents, retefuenteCents: 155_000_000 }]);
  const exogena = await loadExogenaReport(restaurantId, 2026);
  expect(() => JSON.stringify(exogena)).not.toThrow();
});

it("paga sin proveedor, valida el tope, crea y revierte un comprobante por el máximo", async () => {
  const amountCents = 250_000_000_000;
  const body = { category: "Servicios", date, amountCents };
  const plain = await create(request(body));
  const { expense } = await plain.json();
  expect(expense.amountCents).toBe(amountCents);
  const paid = await abono(expense.id, amountCents);
  expect((await paid.json()).expense).toMatchObject({ paidCents: amountCents, payments: [{ amountCents }] });
  const large = { ...body, supplierId, amountCents: EXPENSE_MAX_CENTS };
  const tooLarge = await create(request({ ...large, amountCents: EXPENSE_MAX_CENTS + 1 }));
  expect(tooLarge.status).toBe(400);
  expect(await tooLarge.json()).toEqual({ error: "amount_too_large" });
  const malicious = await create(request({
    category: "Servicios", date, lines: Array.from({ length: 50 }, () => ({ subtotalCents: Number.MAX_SAFE_INTEGER })),
    footerDiscountPct: 70,
  }));
  expect(malicious.status).toBe(400);
  expect(await malicious.json()).toEqual({ error: "amount_too_large" });
  const max = (await (await create(request(large))).json()).expense;
  expect(max.amountCents).toBe(EXPENSE_MAX_CENTS);
  const payment = await voucher(request({
    supplierId, accountCode, date: date.slice(0, 10), amountCents: EXPENSE_MAX_CENTS,
    docs: [{ kind: "expense", id: max.id }], credits: [],
  }));
  expect(payment.status).toBe(201);
  const { id } = await payment.json();
  expect(await loadSupplierPaymentDetail(restaurantId, id)).toMatchObject({ amountCents: EXPENSE_MAX_CENTS });
  await voidSupplierPayment(restaurantId, id, null, null, now);
  expect(await db.expense.findUnique({ where: { id: max.id } })).toMatchObject({ paidAt: null, paidCents: BigInt(0) });
  expect((await abono(max.id, EXPENSE_MAX_CENTS)).status).toBe(201);
  const expected = 3_875_000_000 + amountCents + EXPENSE_MAX_CENTS;
  expect((await computeMonthPnl(restaurantId, range)).expensesCents).toBe(expected);
  await generateJournalForMonth(restaurantId, month, range, { now });
  const entries = await db.journalEntry.findMany({ where: { restaurantId, source: "expense" }, include: { lines: true } });
  const [ledger, daily, balance] = await Promise.all([
    loadLedgerLines(restaurantId, range.to),
    loadEntriesWithLines(restaurantId, range.from, range.to),
    loadTrialBalanceRows(restaurantId, range.from, range.to),
  ]);
  for (const side of ["debitCents", "creditCents"] as const) {
    expect(entries.flatMap(e => e.lines).reduce((s, l) => s + l[side], BigInt(0))).toBe(BigInt(expected));
    expect(ledger.filter(l => l.source === "expense").reduce((s, l) => s + l[side], 0)).toBe(expected);
    expect(daily.filter(e => e.source === "expense").flatMap(e => e.lines).reduce((s, l) => s + l[side], 0)).toBe(expected);
    expect(balance.reduce((s, r) => s + r[side], 0)).toBe(ledger.reduce((s, l) => s + l[side], 0));
  }
});

it("restaura gastos, líneas, retenciones, abonos y comprobantes grandes desde copias v1 y v2", async () => {
  const original = await takeSnapshot(restaurantId);
  expect(original.data.tables.Expense.some(e => e.amountCents === String(EXPENSE_MAX_CENTS))).toBe(true);
  const v1 = await db.restaurantBackup.create({
    data: { ...original, data: JSON.parse(JSON.stringify(original.data)), restaurantId, kind: "manual", expiresAt: new Date(Date.now() + 86_400_000) },
  });
  await db.expense.createMany({ data: Array.from({ length: 400 }, () => ({
    restaurantId, category: "Plantilla", date: new Date(date), amountCents: EXPENSE_MAX_CENTS, recurring: true, description: "X".repeat(300),
  })) });
  const v2 = await createBackup({ restaurantId, kind: "manual" });
  expect((await db.restaurantBackup.findUniqueOrThrow({ where: { id: v2.id } })).data).toMatchObject({ version: 2 });
  for (const backup of [v2, v1]) {
    await db.expense.deleteMany({ where: { restaurantId } });
    await restoreSnapshot({ restaurantId, backupId: backup.id });
    const copy = await takeSnapshot(restaurantId);
    for (const table of ["Expense", "ExpenseLine", "ExpensePayment", "ExpenseRetention", "SupplierPayment", "JournalLine"]) {
      const rows = copy.data.tables[table].filter(e => !e.recurring);
      expect(rows).toEqual(original.data.tables[table]);
    }
  }
}, 30_000);

it("gasto pagado de contado, descuento, IVA, retención y borrador de soporte por encima de INT4", async () => {
  const res = await create(request({
    category: "Servicios", date, supplierId, payFromAccountCode: accountCode,
    lines: [{ subtotalCents: 200_000_000_000, ivaPct: 19 }, { subtotalCents: 50_000_000_000, ivaPct: 19 }],
    footerDiscountCents: 5_000_000_000, retentions: [{ conceptId, amountCents: 9_800_000_000 }],
  }));
  const body = await res.json();
  expect(res.status, JSON.stringify(body)).toBe(201);
  const { expense } = body;
  expect(expense).toMatchObject({
    baseCents: 245_000_000_000, ivaCents: 46_550_000_000, retefuenteCents: 9_800_000_000,
    payableCents: 281_750_000_000, paidCents: 281_750_000_000, payments: [{ amountCents: 281_750_000_000 }],
  });
  const draft = await loadSupportDocDraft(restaurantId, "expense", expense.id, new Date(date));
  expect(draft.lines.map(l => l.lineTotalCents)).toEqual([196_000_000_000, 49_000_000_000]);
  expect(draft.lines.map(l => l.ivaCents)).toEqual([37_240_000_000, 9_310_000_000]);
  expect(() => JSON.stringify(draft)).not.toThrow();
});
