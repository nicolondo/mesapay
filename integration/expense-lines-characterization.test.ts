import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { db } from "../src/lib/db";
import { POST as createExpense } from "../src/app/api/operator/expenses/route";
import { POST as payExpense } from "../src/app/api/operator/expenses/[id]/payments/route";
import { POST as runRecurring } from "../src/app/api/cron/recurring-expenses/route";
import { monthRange } from "../src/lib/erp/accounting";
import { computeMonthPnl } from "../src/lib/erp/accountingData";
import { generateJournalForMonth } from "../src/lib/erp/posting";
import { loadTaxesReport } from "../src/lib/erp/reports/taxesReport";
import { loadRetentionConcepts } from "../src/lib/erp/retenciones";
import { centsToNumber } from "../src/lib/erp/ledgerCents";

/**
 * Caracterización de los gastos de UNA línea: los mismos datos, creados con
 * el formato de siempre (cabecera, sin `lines`), deben dar EXACTAMENTE el
 * mismo asiento, las mismas bolsas de impuestos y el mismo PYG antes y
 * después de que el gasto tenga varios ítems. La foto se tomó con el
 * código de `origin/main` (82962322) en `fixtures/expense-one-line-baseline.json`
 * (EXPENSE_BASELINE_WRITE=1 la reescribe). EXPENSE_BASELINE_KEEP=1 deja
 * los datos en la base (siembra para probar la migración sobre gastos reales)
 * y EXPENSE_BASELINE_EXISTING=1 no siembra: compara los comercios que dejó
 * esa siembra (hecha con el código anterior y migrada después).
 */
const scope = vi.hoisted(() => ({ restaurantId: "" }));
vi.mock("../src/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("../src/auth", () => ({ auth: async () => ({ user: { role: "operator" } }) }));
vi.mock("../src/lib/erp/access", () => ({
  getErpContext: async () => ({ restaurantId: scope.restaurantId, country: "CO", userId: null }),
  isDenied: () => false,
}));
const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(database.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(database.pathname)) {
  throw new Error("Isolated local database required");
}

const FIXTURE = path.join(__dirname, "fixtures", "expense-one-line-baseline.json");
const MONTH = "2026-10";
const OCT = monthRange(MONTH)!;
const NOW = new Date("2026-11-15T10:30:00Z");
const KEEP = process.env.EXPENSE_BASELINE_KEEP === "1";
const EXISTING = process.env.EXPENSE_BASELINE_EXISTING === "1";
const tenants: string[] = [];

type Handler = (r: Request, c: { params: Promise<{ id: string }> }) => Promise<Response>;
const json = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
async function post(body: unknown): Promise<string> {
  const res = await createExpense(new Request("http://localhost/api/operator/expenses", json(body)));
  const out = (await res.json()) as { expense?: { id: string }; error?: string };
  if (res.status !== 201) throw new Error(`POST ${res.status} ${JSON.stringify(out)}`);
  return out.expense!.id;
}
async function pay(id: string, body: unknown) {
  const res = await (payExpense as unknown as Handler)(
    new Request(`http://localhost/api/operator/expenses/${id}/payments`, json(body)),
    { params: Promise.resolve({ id }) },
  );
  if (res.status !== 201) throw new Error(`pay ${res.status}`);
}

/** Un comercio con todos los casos de un gasto de una línea. */
async function seed(name: string, ivaDeductible: boolean) {
  const tenant = await db.restaurant.create({
    data: { name, slug: `caract-${randomUUID()}`, enabledModules: ["accounting"], purchaseIvaDeductible: ivaDeductible, businessDayCutoffHour: 0 },
  });
  tenants.push(tenant.id);
  scope.restaurantId = tenant.id;
  const concepts = await loadRetentionConcepts(tenant.id);
  for (const c of concepts) {
    if (/Servicios|Arrendamientos|ReteIVA|ReteICA/.test(c.name)) await db.retentionConcept.update({ where: { id: c.id }, data: { active: true } });
  }
  const concept = (re: RegExp) => concepts.find((c) => re.test(c.name))!.id;
  const supplier = await db.supplier.create({ data: { restaurantId: tenant.id, name: "Proveedor caracterización", taxId: "900123456-8" } });
  const center = await db.costCenter.create({ data: { restaurantId: tenant.id, name: "Cocina" } });

  // a) Gasto que escribía el código de antes de los impuestos.
  await db.expense.create({
    data: { restaurantId: tenant.id, category: "Arriendo local", amountCents: 300_000_000, date: new Date("2026-10-03T17:00:00Z") },
  });
  // b) Valor plano con centro de costos y cuenta deducida de la categoría.
  await post({ category: "Internet y teléfono", date: "2026-10-03T17:00:00.000Z", amountCents: 15_000_000, costCenterId: center.id });
  // c) IVA 19 % + retefuente servicios + reteIVA, factura, pagado de contado, cuenta fijada.
  await post({
    category: "Mantenimiento nevera", date: "2026-10-10T17:00:00.000Z", supplierId: supplier.id,
    subtotalCents: 100_000_000, ivaPct: 19, accountCode: "514505", costCenterId: center.id,
    retentions: [{ conceptId: concept(/^Servicios/), amountCents: 4_000_000 }, { conceptId: concept(/ReteIVA/), amountCents: 2_850_000 }],
    documentType: "e_invoice", documentNumber: "FE-901", payFromAccountCode: "111005",
  });
  // d) IVA impreso (no cuadra con la tarifa) + descuento + INC, debiéndose, con abono parcial.
  const owed = await post({
    category: "Publicidad redes", date: "2026-10-12T17:00:00.000Z", supplierId: supplier.id,
    subtotalCents: 50_000_037, discountCents: 5_000_011, ivaPct: 5, ivaCents: 2_250_003, incCents: 1_600_000,
    retentions: [{ conceptId: concept(/ReteICA/), amountCents: 311_111 }],
    documentType: "charge_account", documentNumber: "CC-77", dueAt: "2026-10-30T17:00:00.000Z",
  });
  await pay(owed, { amountCents: 10_000_000, paidAt: "2026-10-20T17:00:00.000Z", accountCode: "110505" });
  // e) Arriendo con retefuente, mismo día que (c) para agrupar por cuenta y centro.
  await post({
    category: "Arriendo bodega", date: "2026-10-10T17:00:00.000Z", supplierId: supplier.id,
    subtotalCents: 80_000_000, retentions: [{ conceptId: concept(/^Arrendamientos/), amountCents: 2_800_000 }],
    documentType: "charge_account", documentNumber: "CC-78",
  });
  // f) Plantilla recurrente con IVA y su copia del cron.
  const tpl = await post({
    category: "Mantenimiento mensual", date: "2026-10-01T17:00:00.000Z", supplierId: supplier.id,
    subtotalCents: 40_000_000, ivaPct: 19, costCenterId: center.id,
    retentions: [{ conceptId: concept(/^Servicios/), amountCents: 1_600_000 }],
    recurring: true, recurringDay: 15,
  });
  await db.expense.update({ where: { id: tpl }, data: { createdAt: new Date("2026-10-01T12:00:00Z") } });
  vi.stubEnv("CRON_SECRET", "s");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-15T12:00:00Z"));
  try {
    const res = await runRecurring(new Request("http://localhost/api/cron/recurring-expenses", { method: "POST", headers: { "x-cron-secret": "s" } }));
    expect(await res.json()).toMatchObject({ created: 1 });
  } finally {
    vi.useRealTimers();
  }
  return tenant.id;
}

/** Lo que importa de los reportes, sin ids. */
async function snapshot(restaurantId: string) {
  await generateJournalForMonth(restaurantId, MONTH, OCT, { now: NOW });
  const entries = await db.journalEntry.findMany({
    where: { restaurantId, sourceRef: MONTH, source: { in: ["expense", "expense_payment"] } },
    include: { lines: { include: { costCenter: { select: { name: true } } } } },
    orderBy: [{ date: "asc" }, { source: "asc" }],
  });
  const journal = entries.map((e) => ({
    source: e.source,
    date: e.date.toISOString(),
    memo: e.memo,
    lines: e.lines
      .map((l) => ({
        code: l.accountCode,
        debit: centsToNumber(l.debitCents),
        credit: centsToNumber(l.creditCents),
        memo: l.memo ?? null,
        costCenter: l.costCenter?.name ?? null,
      }))
      .sort((a, b) => `${a.code}|${a.costCenter}|${a.debit}|${a.credit}`.localeCompare(`${b.code}|${b.costCenter}|${b.debit}|${b.credit}`)),
  }));
  const report = await loadTaxesReport(restaurantId, { desde: "2026-10-01", hasta: "2026-10-31" } as never);
  const taxes = report.documental.expenses.map((b) => ({ kind: b.kind, pct: b.pct, baseCents: b.baseCents, taxCents: b.taxCents }));
  const pnl = await computeMonthPnl(restaurantId, OCT);
  return {
    journal,
    taxes,
    pnl: { expensesCents: pnl.expensesCents, byCategory: [...pnl.expensesByCategory].sort((a, b) => a.category.localeCompare(b.category)) },
  };
}

let snapshots: Record<string, unknown> = {};

async function existing(name: string): Promise<string> {
  const rows = await db.restaurant.findMany({ where: { name }, select: { id: true } });
  if (rows.length !== 1) throw new Error(`se esperaba un comercio «${name}» sembrado, hay ${rows.length}`);
  return rows[0]!.id;
}

beforeAll(async () => {
  const tenant = (name: string, ivaDeductible: boolean) => (EXISTING ? existing(name) : seed(name, ivaDeductible));
  snapshots = {
    deductible: await snapshot(await tenant("Caracterización IVA descontable", true)),
    notDeductible: await snapshot(await tenant("Caracterización IVA no descontable", false)),
  };
}, 60_000);

afterAll(async () => {
  if (!KEEP && !EXISTING) {
    for (const id of tenants) {
      await db.journalEntry.deleteMany({ where: { restaurantId: id } });
      await db.restaurant.deleteMany({ where: { id } });
    }
  }
  await db.$disconnect();
});

describe("gasto de una línea: caracterización contra origin/main", () => {
  it("mismos asientos, bolsas de impuestos y PYG que la foto tomada con el código anterior", () => {
    if (process.env.EXPENSE_BASELINE_WRITE === "1") writeFileSync(FIXTURE, `${JSON.stringify(snapshots, null, 2)}\n`);
    const baseline = JSON.parse(readFileSync(FIXTURE, "utf8")) as Record<string, unknown>;
    expect(snapshots).toEqual(baseline);
  });
});
