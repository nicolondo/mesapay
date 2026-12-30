import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { db } from "../src/lib/db";
import { GET as listExpenses, POST as createExpense } from "../src/app/api/operator/expenses/route";
import { DELETE as deleteExpense, GET as getExpense, PATCH as patchExpense } from "../src/app/api/operator/expenses/[id]/route";
import { POST as runRecurring } from "../src/app/api/cron/recurring-expenses/route";
import { monthRange } from "../src/lib/erp/accounting";
import { computeMonthPnl } from "../src/lib/erp/accountingData";
import { generateJournalForMonth } from "../src/lib/erp/posting";
import { loadTaxesReport } from "../src/lib/erp/reports/taxesReport";
import { loadRetentionConcepts } from "../src/lib/erp/retenciones";
import { centsToNumber, readCents } from "../src/lib/erp/ledgerCents";
import { ensureChartOfAccounts } from "../src/lib/erp/ledger";
import { loadSupportDocDraft } from "../src/lib/dian/supportDocument/source";
import { effectiveExpenseLines } from "../src/lib/erp/expenseLines";
import { loadExpenseTaxDocs } from "../src/lib/erp/reports/taxesQueries";
import { expenseDetailRows } from "../src/lib/erp/reports/taxesDetail";

/**
 * Gastos con VARIOS ÍTEMS contra PostgreSQL real (migración
 * 20261217120000_expense_lines): crear, editar quitando un ítem y borrar;
 * el asiento debita cada ítem a su cuenta y centro y cuadra al centavo;
 * Impuestos reparte el IVA por tarifa; PYG, lista, recurrentes, documento
 * soporte y seguridad entre comercios. Y el relleno de la migración.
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

const MONTH = "2026-10";
const OCT = monthRange(MONTH)!;
const NOW = new Date("2026-11-15T10:30:00Z");
const tenants: string[] = [];
let rid = "";
let supplierId = "";
let kitchen = "";
let hall = "";
let concepts: Record<string, string> = {};

type Handler = (r: Request, c: { params: Promise<{ id: string }> }) => Promise<Response>;
type Json = Record<string, unknown> & { error?: string; expense?: { id: string; lines: Array<Record<string, unknown>> } };
const json = (body: unknown, method = "POST") => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
async function post(body: unknown) {
  const res = await createExpense(new Request("http://localhost/api/operator/expenses", json(body)));
  return { status: res.status, body: (await res.json()) as Json };
}
async function patch(id: string, body: unknown) {
  const res = await (patchExpense as unknown as Handler)(new Request(`http://localhost/api/operator/expenses/${id}`, json(body, "PATCH")), { params: Promise.resolve({ id }) });
  return { status: res.status, body: (await res.json()) as Json };
}
async function journal(restaurantId: string) {
  await generateJournalForMonth(restaurantId, MONTH, OCT, { now: NOW });
  return db.journalEntry.findMany({
    where: { restaurantId, sourceRef: MONTH, source: "expense" },
    include: { lines: true },
  });
}
const net = (entries: Awaited<ReturnType<typeof journal>>, code: string, costCenterId?: string | null) =>
  entries
    .flatMap((e) => e.lines)
    .filter((l) => l.accountCode.startsWith(code) && (costCenterId === undefined || l.costCenterId === costCenterId))
    .reduce((s, l) => s + centsToNumber(l.debitCents) - centsToNumber(l.creditCents), 0);

async function tenant(name: string, ivaDeductible: boolean) {
  const t = await db.restaurant.create({
    data: { name, slug: `items-${randomUUID()}`, enabledModules: ["accounting"], purchaseIvaDeductible: ivaDeductible, businessDayCutoffHour: 0 },
  });
  tenants.push(t.id);
  await ensureChartOfAccounts(t.id);
  return t.id;
}

/** El documento de 3 ítems del recorrido: 19 % y 5 %, descuento de línea y de pie, retefuente y reteIVA. */
const THREE = () => ({
  category: "Mantenimiento local",
  date: "2026-10-14T17:00:00.000Z",
  supplierId,
  documentType: "e_invoice",
  documentNumber: "FE-3301",
  lines: [
    { description: "Repuesto nevera", subtotalCents: 60_000_000, ivaPct: 19, accountCode: "514505", costCenterId: kitchen },
    { description: "Volantes", subtotalCents: 30_000_000, ivaPct: 5, discountPct: 10, accountCode: "529505", costCenterId: hall },
    { description: "Mano de obra", subtotalCents: 10_000_000, ivaPct: 19, accountCode: "514505", costCenterId: kitchen },
  ],
  footerDiscountCents: 1_000_000,
  retentions: [
    { conceptId: concepts.servicios, amountCents: 3_000_000 },
    { conceptId: concepts.reteiva, amountCents: 2_000_000 },
  ],
});

beforeAll(async () => {
  rid = scope.restaurantId = await tenant("Gastos con ítems", true);
  const list = await loadRetentionConcepts(rid);
  for (const c of list) if (/^Servicios|ReteIVA/.test(c.name)) await db.retentionConcept.update({ where: { id: c.id }, data: { active: true } });
  concepts = {
    servicios: list.find((c) => c.name.startsWith("Servicios"))!.id,
    reteiva: list.find((c) => c.name.startsWith("ReteIVA"))!.id,
  };
  supplierId = (await db.supplier.create({ data: { restaurantId: rid, name: "Refrigeración Andina", taxId: "901944469-1" } })).id;
  kitchen = (await db.costCenter.create({ data: { restaurantId: rid, name: "Cocina" } })).id;
  hall = (await db.costCenter.create({ data: { restaurantId: rid, name: "Salón" } })).id;
});

afterAll(async () => {
  for (const id of tenants) {
    await db.journalEntry.deleteMany({ where: { restaurantId: id } });
    await db.restaurant.deleteMany({ where: { id } });
  }
  await db.$disconnect();
});

describe("gasto de 3 ítems con dos tarifas de IVA y retenciones (PostgreSQL)", () => {
  let id = "";

  it("se guarda con sus ítems; la cabecera es la suma exacta y lleva la cuenta y el centro del principal", async () => {
    const created = await post(THREE());
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    id = created.body.expense!.id;
    const e = await readCents(db.expense.findUniqueOrThrow({ where: { id }, include: { lines: { orderBy: { position: "asc" } }, retentions: true } }));
    // Líneas: 600.000 | 300.000 − 10 % = 270.000 | 100.000 ; pie 10.000 prorrateado sobre 970.000.
    expect(e.lines.map((l) => [l.position, l.baseCents + l.orderDiscountCents, l.orderDiscountCents, l.ivaPct])).toEqual([
      [0, 60_000_000, 618_557, 19],
      // Resto mayor (como la OC): 618.556,70 · 278.350,52 · 103.092,78 → los 2 centavos a .78 y .70.
      [1, 27_000_000, 278_350, 5],
      [2, 10_000_000, 103_093, 19],
    ]);
    const sum = (k: "baseCents" | "ivaCents" | "costCents" | "incCents") => e.lines.reduce((s, l) => s + l[k], 0);
    expect(sum("baseCents")).toBe(e.baseCents);
    expect(sum("ivaCents")).toBe(e.ivaCents);
    expect(sum("costCents")).toBe(e.amountCents);
    expect(e.discountCents).toBe(3_000_000 + 1_000_000);
    expect(e.baseCents).toBe(96_000_000);
    expect(e.payableCents).toBe(e.baseCents + e.ivaCents - 5_000_000);
    expect(e).toMatchObject({ accountCode: "514505", costCenterId: kitchen, ivaPct: 19, footerDiscountCents: 1_000_000, footerDiscountPct: null });
    // Retenciones del DOCUMENTO: base = Σ bases, reteIVA sobre Σ IVA.
    expect(e.retentions.map((r) => [r.kind, r.baseCents]).sort()).toEqual([["retefuente", 96_000_000], ["reteiva", e.ivaCents]].sort());
  });

  it("el asiento debita cada ítem a SU cuenta y SU centro, IVA descontable y cuadra al centavo", async () => {
    const e = await readCents(db.expense.findUniqueOrThrow({ where: { id }, include: { lines: true } }));
    const entries = await journal(rid);
    for (const entry of entries) {
      const d = entry.lines.reduce((s, l) => s + centsToNumber(l.debitCents), 0);
      const c = entry.lines.reduce((s, l) => s + centsToNumber(l.creditCents), 0);
      expect(d).toBe(c);
    }
    const byCenter = (cc: string) => e.lines.filter((l) => l.costCenterId === cc).reduce((s, l) => s + l.costCents, 0);
    expect(net(entries, "514505", kitchen)).toBe(byCenter(kitchen));
    expect(net(entries, "529505", hall)).toBe(byCenter(hall));
    expect(net(entries, "2408")).toBe(e.ivaCents);
    expect(net(entries, "236505")).toBe(-3_000_000);
    expect(net(entries, "236705")).toBe(-2_000_000);
    expect(net(entries, "233505")).toBe(-e.payableCents);
  });

  it("Impuestos reparte el IVA por tarifa y el PYG lleva el costo", async () => {
    const e = await readCents(db.expense.findUniqueOrThrow({ where: { id }, include: { lines: true } }));
    const report = await loadTaxesReport(rid, { desde: "2026-10-01", hasta: "2026-10-31" } as never);
    const bucket = (pct: number) => report.documental.expenses.find((b) => b.kind === "iva" && b.pct === pct)!;
    const at = (pct: number) => e.lines.filter((l) => l.ivaPct === pct);
    expect(bucket(19)).toMatchObject({ baseCents: at(19).reduce((s, l) => s + l.baseCents, 0), taxCents: at(19).reduce((s, l) => s + l.ivaCents, 0) });
    expect(bucket(5)).toMatchObject({ baseCents: at(5).reduce((s, l) => s + l.baseCents, 0), taxCents: at(5).reduce((s, l) => s + l.ivaCents, 0) });
    const pnl = await computeMonthPnl(rid, OCT);
    expect(pnl.expensesCents).toBe(e.amountCents);
  });

  it("la lista lo devuelve con sus ítems y el filtro por cuenta lo encuentra por CUALQUIER ítem", async () => {
    const res = await listExpenses(new Request("http://localhost/api/operator/expenses?month=2026-10&account=529505"));
    const body = (await res.json()) as { expenses: Array<{ id: string; lines: Array<{ accountCode: string; implicit: boolean }> }> };
    expect(body.expenses.map((x) => x.id)).toEqual([id]);
    expect(body.expenses[0]!.lines.map((l) => [l.accountCode, l.implicit])).toEqual([["514505", false], ["529505", false], ["514505", false]]);
    const search = await listExpenses(new Request("http://localhost/api/operator/expenses?month=2026-10&q=5295"));
    expect(((await search.json()) as { expenses: unknown[] }).expenses).toHaveLength(1);
    // El buscador encuentra el gasto por lo que dice un ítem (sin descripción general).
    const byItem = await listExpenses(new Request("http://localhost/api/operator/expenses?month=2026-10&q=volantes"));
    expect(((await byItem.json()) as { expenses: Array<{ id: string }> }).expenses.map((x) => x.id)).toEqual([id]);
    const other = await listExpenses(new Request("http://localhost/api/operator/expenses?month=2026-10&account=5120"));
    expect(((await other.json()) as { expenses: unknown[] }).expenses).toHaveLength(0);
  });

  it("«Impuestos detallados» (y su Excel/PDF): una fila por tarifa con la base de sus ítems", async () => {
    const e = await readCents(db.expense.findUniqueOrThrow({ where: { id }, include: { lines: true } }));
    const docs = await loadExpenseTaxDocs(rid, new Date("2026-10-01T00:00:00Z"), new Date("2026-11-01T00:00:00Z"));
    const rows = expenseDetailRows(docs.filter((d) => d.expenseId === id));
    const at = (pct: number) => e.lines.filter((l) => l.ivaPct === pct);
    expect(rows.map((r) => [r.kind, r.pct, r.baseCents, r.valorCents])).toEqual([
      ["iva", 5, at(5).reduce((s2, l) => s2 + l.baseCents, 0), at(5).reduce((s2, l) => s2 + l.ivaCents, 0)],
      ["iva", 19, at(19).reduce((s2, l) => s2 + l.baseCents, 0), at(19).reduce((s2, l) => s2 + l.ivaCents, 0)],
    ]);
    expect(rows.reduce((s2, r) => s2 + r.baseCents, 0)).toBe(e.baseCents);
  });

  it("documento soporte: una línea por ítem con su tarifa (armado, sin transmitir)", async () => {
    const draft = await loadSupportDocDraft(rid, "expense", id, new Date("2026-10-14T20:00:00Z"));
    expect(draft.lines.map((l) => [l.description, l.ivaPct])).toEqual([["Repuesto nevera", "19.00"], ["Volantes", "5.00"], ["Mano de obra", "19.00"]]);
    const e = await readCents(db.expense.findUniqueOrThrow({ where: { id } }));
    expect(draft.lines.reduce((s, l) => s + l.lineTotalCents, 0)).toBe(e.baseCents);
    expect(draft.lines.reduce((s, l) => s + l.ivaCents, 0)).toBe(e.ivaCents);
  });

  it("editar quitando un ítem reemplaza los ítems, recalcula todo y el asiento sigue cuadrado", async () => {
    const body = THREE();
    const res = await patch(id, { lines: [body.lines[0], body.lines[2]], footerDiscountCents: null, retentions: [{ conceptId: concepts.servicios, amountCents: 2_800_000 }] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const e = await readCents(db.expense.findUniqueOrThrow({ where: { id }, include: { lines: { orderBy: { position: "asc" } } } }));
    expect(e.lines.map((l) => [l.position, l.description, l.baseCents])).toEqual([[0, "Repuesto nevera", 60_000_000], [1, "Mano de obra", 10_000_000]]);
    expect(e).toMatchObject({ baseCents: 70_000_000, ivaCents: 13_300_000, amountCents: 70_000_000, discountCents: 0, payableCents: 80_500_000 });
    const entries = await journal(rid);
    expect(net(entries, "529505")).toBe(0);
    expect(net(entries, "514505", kitchen)).toBe(70_000_000);
    // El formato de UNA línea ya no es ambiguo con dos ítems: se rechaza.
    expect((await patch(id, { subtotalCents: 1_000 })).body).toEqual({ error: "lines_required" });
  });

  it("seguridad: centro, cuenta o gasto de otro comercio no se aceptan", async () => {
    const otherRid = await tenant("Otro comercio", true);
    const foreignCenter = (await db.costCenter.create({ data: { restaurantId: otherRid, name: "Ajeno" } })).id;
    const bad = THREE();
    bad.lines[0]!.costCenterId = foreignCenter;
    expect((await post(bad)).body).toEqual({ error: "invalid" });
    const badAccount = THREE();
    badAccount.lines[1]!.accountCode = "999999";
    expect((await post(badAccount)).body).toEqual({ error: "line_account_not_found" });
    // Tampoco una cuenta que no es de gasto/costo (caja), una inactiva o una
    // agrupadora sin auxiliares imputables.
    for (const code of ["110505", "2408"]) {
      const b = { ...THREE(), documentNumber: `FE-acc-${code}` };
      b.lines[1]!.accountCode = code;
      expect((await post(b)).body, code).toEqual({ error: "line_account_not_found" });
    }
    await db.ledgerAccount.updateMany({ where: { restaurantId: rid, code: "513595" }, data: { active: false } });
    const inactive = { ...THREE(), documentNumber: "FE-acc-inactive" };
    inactive.lines[1]!.accountCode = "513595";
    expect((await post(inactive)).body).toEqual({ error: "line_account_not_found" });
    await db.ledgerAccount.updateMany({ where: { restaurantId: rid, code: "513595" }, data: { active: true } });
    // Una agrupadora de gasto CON auxiliar imputable sí (el motor la resuelve, como siempre).
    const parent = { ...THREE(), documentNumber: "FE-acc-parent" };
    parent.lines[1]!.accountCode = "5135";
    expect((await post(parent)).status).toBe(201);
    // Un gasto de otro comercio no se ve ni se edita.
    scope.restaurantId = otherRid;
    try {
      const res = await (getExpense as unknown as Handler)(new Request(`http://localhost/api/operator/expenses/${id}`), { params: Promise.resolve({ id }) });
      expect(res.status).toBe(404);
      expect((await patch(id, { lines: THREE().lines })).body).toEqual({ error: "not_found" });
    } finally {
      scope.restaurantId = rid;
    }
    // La base de datos tampoco deja colgar una línea de un gasto de otro comercio.
    await expect(
      db.expenseLine.create({ data: { expenseId: id, restaurantId: otherRid, position: 9, subtotalCents: 1, baseCents: 1, costCents: 1 } }),
    ).rejects.toThrow();
    // Ni importes que no cuadran.
    await expect(
      db.expenseLine.create({ data: { expenseId: id, restaurantId: rid, position: 9, subtotalCents: 10, baseCents: 5, costCents: 5 } }),
    ).rejects.toThrow();
    // Lo que no cabe se rechaza con su motivo (nunca un 500 ni un valor truncado).
    const huge = { ...THREE(), documentNumber: "FE-huge", lines: [{ subtotalCents: 5_000_000_000_000 }, { subtotalCents: 5_000_000_000_001 }] };
    expect(await post(huge)).toEqual({ status: 400, body: { error: "amount_too_large" } });
    expect((await post({ ...huge, lines: [{ subtotalCents: 10_000_000_000_001 }] })).body).toEqual({ error: "amount_too_large" });
    expect((await post({ category: "X", date: "2026-10-14T17:00:00.000Z", amountCents: 10_000_000_000_001 })).body).toEqual({ error: "amount_too_large" });
    expect((await post({ ...THREE(), documentNumber: "FE-iva", lines: [{ subtotalCents: 9_000_000_000_000, ivaPct: 19 }], retentions: [] })).body).toEqual({ error: "amount_too_large" });
    // Ni más ítems de los permitidos.
    const many = { ...THREE(), documentNumber: "FE-many", lines: Array.from({ length: 51 }, () => ({ subtotalCents: 100 })) };
    expect((await post(many)).body).toEqual({ error: "invalid" });
  });

  it("borrar el gasto borra sus ítems", async () => {
    const res = await (deleteExpense as unknown as Handler)(new Request(`http://localhost/api/operator/expenses/${id}`, { method: "DELETE" }), { params: Promise.resolve({ id }) });
    expect(res.status).toBe(200);
    expect(await db.expenseLine.count({ where: { expenseId: id } })).toBe(0);
  });
});

describe("IVA no descontable, recurrentes y compatibilidad con la versión anterior", () => {
  it("sin IVA descontable, cada ítem lleva al costo SU IVA (a su tarifa) y el asiento no toca 2408", async () => {
    const nd = await tenant("No descuenta IVA", false);
    scope.restaurantId = nd;
    try {
      const s = (await db.supplier.create({ data: { restaurantId: nd, name: "Proveedor" } })).id;
      const res = await post({
        category: "Servicios varios", date: "2026-10-20T17:00:00.000Z", supplierId: s,
        lines: [{ subtotalCents: 1_000_000, ivaPct: 19, accountCode: "514505" }, { subtotalCents: 500_000, ivaPct: 5, accountCode: "529505" }],
      });
      expect(res.status).toBe(201);
      const e = await readCents(db.expense.findUniqueOrThrow({ where: { id: res.body.expense!.id }, include: { lines: { orderBy: { position: "asc" } } } }));
      expect(e.lines.map((l) => l.costCents)).toEqual([1_190_000, 525_000]);
      const entries = await journal(nd);
      expect(net(entries, "514505")).toBe(1_190_000);
      expect(net(entries, "529505")).toBe(525_000);
      expect(net(entries, "2408")).toBe(0);
    } finally {
      scope.restaurantId = rid;
    }
  });

  it.each([1, 100_000])("la copia de una plantilla de 2 ítems lleva los mismos ítems (factor %i)", async (factor) => {
    const tpl = await post({
      category: "Aseo mensual", date: "2026-10-01T17:00:00.000Z", supplierId,
      lines: [{ subtotalCents: 2_000_000 * factor, ivaPct: 19, accountCode: "514505", costCenterId: kitchen }, { subtotalCents: 1_000_000 * factor, accountCode: "529505", costCenterId: hall }],
      recurring: true, recurringDay: 18,
    });
    expect(tpl.status).toBe(201);
    await db.expense.update({ where: { id: tpl.body.expense!.id }, data: { createdAt: new Date("2026-10-01T12:00:00Z") } });
    vi.stubEnv("CRON_SECRET", "s");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-18T12:00:00Z"));
    try {
      const res = await runRecurring(new Request("http://localhost/api/cron/recurring-expenses", { method: "POST", headers: { "x-cron-secret": "s" } }));
      expect(await res.json()).toMatchObject({ created: 1 });
    } finally {
      vi.useRealTimers();
    }
    const copy = await readCents(db.expense.findFirstOrThrow({ where: { templateId: tpl.body.expense!.id }, include: { lines: { orderBy: { position: "asc" } } } }));
    expect(copy.lines.map((l) => [l.accountCode, l.costCenterId, l.baseCents, l.ivaCents])).toEqual([
      ["514505", kitchen, 2_000_000 * factor, 380_000 * factor],
      ["529505", hall, 1_000_000 * factor, 0],
    ]);
    expect(copy.lines.reduce((s, l) => s + l.costCents, 0)).toBe(copy.amountCents);
    // La prueba de la migración histórica de ítems exige sólo datos INT4.
    await db.expense.deleteMany({ where: { id: { in: [copy.id, tpl.body.expense!.id] } } });
  });

  it("un gasto creado por la versión anterior (sin ítems) se lee como una línea y se edita bien", async () => {
    const legacy = await db.expense.create({
      data: { restaurantId: rid, category: "Arriendo", amountCents: 50_000_000, costCenterId: hall, date: new Date("2026-10-22T17:00:00Z") },
    });
    const res = await (getExpense as unknown as Handler)(new Request(`http://localhost/api/operator/expenses/${legacy.id}`), { params: Promise.resolve({ id: legacy.id }) });
    const body = (await res.json()) as { expense: { lines: Array<Record<string, unknown>> } };
    expect(body.expense.lines).toEqual([expect.objectContaining({ implicit: true, baseCents: 50_000_000, costCenterId: hall })]);
    // El formulario de siempre (una línea) lo edita y le crea su fila.
    const edited = await patch(legacy.id, { accountCode: "512010" });
    expect(edited.status).toBe(200);
    expect(await readCents(db.expenseLine.findMany({ where: { expenseId: legacy.id }, select: { accountCode: true, costCenterId: true, costCents: true } }))).toEqual([
      { accountCode: "512010", costCenterId: hall, costCents: 50_000_000 },
    ]);
  });

  it("si la versión anterior edita la cabecera de un gasto de varios ítems (regreso de versión), manda la cabecera", async () => {
    const res = await post({
      category: "Varios", date: "2026-10-23T17:00:00.000Z",
      lines: [{ subtotalCents: 300_000, accountCode: "514505" }, { subtotalCents: 200_000, accountCode: "529505" }],
    });
    const id = res.body.expense!.id;
    // Lo que haría el código anterior: sólo conoce la cabecera.
    await db.expense.update({ where: { id }, data: { amountCents: 600_000, baseCents: 600_000, payableCents: 600_000 } });
    const e = await readCents(db.expense.findUniqueOrThrow({ where: { id }, include: { lines: true } }));
    expect(effectiveExpenseLines(e)).toEqual([expect.objectContaining({ implicit: true, costCents: 600_000, accountCode: "514505" })]);
    // Ningún lector usa esas filas desfasadas: ni el filtro por cuenta de la
    // lista ni el buscador las ven (529505 ya no es de ese gasto), y la
    // exportación tampoco.
    const byAccount = await listExpenses(new Request("http://localhost/api/operator/expenses?month=2026-10&account=529505"));
    expect(((await byAccount.json()) as { expenses: Array<{ id: string }> }).expenses.map((x) => x.id)).not.toContain(id);
    const byTerm = await listExpenses(new Request("http://localhost/api/operator/expenses?month=2026-10&q=529505"));
    expect(((await byTerm.json()) as { expenses: Array<{ id: string }> }).expenses.map((x) => x.id)).not.toContain(id);
    const byHeader = await listExpenses(new Request("http://localhost/api/operator/expenses?month=2026-10&account=514505"));
    expect(((await byHeader.json()) as { expenses: Array<{ id: string }> }).expenses.map((x) => x.id)).toContain(id);
    // La versión anterior cambia SOLO la cuenta de un gasto de varios ítems: manda la cabecera.
    const two = await post({
      category: "Varios dos", date: "2026-10-23T17:00:00.000Z",
      lines: [{ subtotalCents: 300_000, accountCode: "514505" }, { subtotalCents: 200_000, accountCode: "529505" }],
    });
    await db.expense.update({ where: { id: two.body.expense!.id }, data: { accountCode: "512010" } });
    const e2 = await readCents(db.expense.findUniqueOrThrow({ where: { id: two.body.expense!.id }, include: { lines: true } }));
    expect(effectiveExpenseLines(e2)).toEqual([expect.objectContaining({ implicit: true, accountCode: "512010", costCents: 500_000 })]);
    const entries = await journal(rid);
    const day = entries.find((x) => x.date.toISOString().startsWith("2026-10-23"))!;
    expect(day.lines.filter((l) => l.accountCode.startsWith("512010")).reduce((s2, l) => s2 + centsToNumber(l.debitCents), 0)).toBe(500_000);
    // La verificación de la migración SÍ detecta ese descuadre (se prueba abajo sin él).
    await db.expense.deleteMany({ where: { id: { in: [id, two.body.expense!.id] } } });
  });
});

describe("migración 20261217120000_expense_lines: relleno idempotente y verificación", () => {
  it("un gasto sin ítems recibe UNA línea copia de su cabecera; correrlo dos veces no duplica; la verificación pasa", async () => {
    const legacy = await db.expense.create({
      data: {
        restaurantId: rid, category: "Publicidad", amountCents: 46_600_026, baseCents: 45_000_026, discountCents: 5_000_011,
        ivaPct: 5, ivaCents: 2_250_003, ivaDeductible: true, incCents: 1_600_000, payableCents: 48_850_029,
        accountCode: "529505", costCenterId: kitchen, date: new Date("2026-10-24T17:00:00Z"),
      },
    });
    const before = await readCents(db.expense.findUniqueOrThrow({ where: { id: legacy.id } }));
    const sql = readFileSync(path.resolve(__dirname, "../prisma/migrations/20261217120000_expense_lines/migration.sql"), "utf8");
    const block = (name: string) => new RegExp(`-- ${name}:start\\n([\\s\\S]*?)-- ${name}:end`).exec(sql)![1]!;
    const backfill = block("backfill").replace(/^\s*--.*$/gm, "").trim().replace(/;$/, "");
    const verify = block("verify").replace(/^\s*--.*$/gm, "").trim().replace(/;$/, "");
    const precheck = block("precheck").replace(/^\s*--.*$/gm, "").trim().replace(/;$/, "");
    await db.$executeRawUnsafe(precheck);
    await db.$executeRawUnsafe(backfill);
    await db.$executeRawUnsafe(backfill);
    await db.$executeRawUnsafe(verify);
    const lines = await readCents(db.expenseLine.findMany({ where: { expenseId: legacy.id } }));
    expect(lines).toEqual([
      expect.objectContaining({
        position: 0, accountCode: "529505", costCenterId: kitchen, subtotalCents: 50_000_037, discountCents: 5_000_011,
        orderDiscountCents: 0, baseCents: 45_000_026, ivaPct: 5, ivaCents: 2_250_003, incCents: 1_600_000, costCents: 46_600_026,
      }),
    ]);
    // La cabecera no cambió.
    expect(await readCents(db.expense.findUniqueOrThrow({ where: { id: legacy.id } }))).toEqual(before);
    // Y la fila rellenada describe la cabecera (los lectores la usan tal cual).
    const withLines = await readCents(db.expense.findUniqueOrThrow({ where: { id: legacy.id }, include: { lines: true } }));
    expect(effectiveExpenseLines(withLines)[0]!.implicit).toBe(false);
    // La verificación no es decorativa: una cabecera que no es la suma de sus líneas la hace fallar.
    await db.expense.update({ where: { id: legacy.id }, data: { amountCents: 46_600_027 } });
    await expect(db.$executeRawUnsafe(verify)).rejects.toThrow(/suma de líneas no es su cabecera/);
    await db.expense.delete({ where: { id: legacy.id } });
    // Un gasto cuyo valor de lista (base + descuento) no cabe en INTEGER detiene
    // la migración con un mensaje claro, en vez de desbordar o truncar.
    const tooBig = await db.expense.create({
      data: { restaurantId: rid, category: "Enorme", amountCents: 2_000_000_000, baseCents: 2_000_000_000, discountCents: 200_000_000, date: new Date("2026-10-24T17:00:00Z") },
    });
    await expect(db.$executeRawUnsafe(precheck)).rejects.toThrow(/importes fuera de rango/);
    await db.expense.delete({ where: { id: tooBig.id } });
  });
});
