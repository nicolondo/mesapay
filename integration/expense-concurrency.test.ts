import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { POST as createExpense } from "../src/app/api/operator/expenses/route";
import { PATCH as patchExpense } from "../src/app/api/operator/expenses/[id]/route";
import { POST as payExpense } from "../src/app/api/operator/expenses/[id]/payments/route";
import { POST as runRecurring } from "../src/app/api/cron/recurring-expenses/route";
import { ensureChartOfAccounts } from "../src/lib/erp/ledger";

/**
 * Concurrencia de los gastos contra PostgreSQL real: dos ediciones a la vez,
 * edición + abono y dos corridas del cron. Una «compuerta» detiene cada
 * edición justo después de calcular sus montos, para que el cruce ocurra
 * siempre igual (sin depender de la suerte de los tiempos).
 */
const scope = vi.hoisted(() => ({ restaurantId: "" }));
const gate = vi.hoisted(() => ({
  on: false,
  waiting: 0,
  arrived: null as null | (() => void),
  release: [] as Array<() => void>,
}));
vi.mock("../src/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("../src/auth", () => ({ auth: async () => ({ user: { role: "operator" } }) }));
vi.mock("../src/lib/erp/access", () => ({
  getErpContext: async () => ({ restaurantId: scope.restaurantId, country: "CO", userId: null }),
  isDenied: () => false,
}));
vi.mock("../src/lib/erp/expenseShared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/erp/expenseShared")>();
  return {
    ...actual,
    resolveExpenseTaxes: async (args: Parameters<typeof actual.resolveExpenseTaxes>[0]) => {
      const r = await actual.resolveExpenseTaxes(args);
      if (gate.on) {
        gate.waiting++;
        gate.arrived?.();
        // Espera a que la suelten, o 1,5 s (si la otra edición quedó bloqueada antes de llegar).
        await new Promise<void>((resolve) => {
          gate.release.push(resolve);
          setTimeout(resolve, 1_500);
        });
      }
      return r;
    },
  };
});
const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(database.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(database.pathname)) {
  throw new Error("Isolated local database required");
}

type Handler = (r: Request, c: { params: Promise<{ id: string }> }) => Promise<Response>;
const json = (body: unknown, method = "POST") => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const tenants: string[] = [];

async function tenant() {
  const t = await db.restaurant.create({
    data: { name: "Concurrencia de gastos", slug: `conc-${randomUUID()}`, enabledModules: ["accounting"], purchaseIvaDeductible: true, businessDayCutoffHour: 0 },
  });
  tenants.push(t.id);
  await ensureChartOfAccounts(t.id);
  scope.restaurantId = t.id;
  return t.id;
}
async function create(body: Record<string, unknown>) {
  const res = await createExpense(new Request("http://localhost/api/operator/expenses", json({ category: "Mantenimiento", date: "2026-10-14T17:00:00.000Z", ...body })));
  const out = (await res.json()) as { expense: { id: string } };
  expect(res.status).toBe(201);
  return out.expense.id;
}
async function patch(id: string, body: unknown) {
  const res = await (patchExpense as unknown as Handler)(new Request(`http://localhost/api/operator/expenses/${id}`, json(body, "PATCH")), { params: Promise.resolve({ id }) });
  return { status: res.status, body: await res.json().catch(() => null) };
}
async function pay(id: string, amountCents: number) {
  const res = await (payExpense as unknown as Handler)(
    new Request(`http://localhost/api/operator/expenses/${id}/payments`, json({ amountCents, accountCode: "110505", paidAt: "2026-10-20T17:00:00.000Z" })),
    { params: Promise.resolve({ id }) },
  );
  return { status: res.status, body: await res.json().catch(() => null) };
}
function openGate() {
  gate.on = true;
  gate.waiting = 0;
  gate.release = [];
  return new Promise<void>((resolve) => {
    gate.arrived = resolve;
  });
}
function closeGate() {
  gate.on = false;
  gate.arrived = null;
  for (const r of gate.release.splice(0)) r();
}

beforeAll(async () => {
  await tenant();
});

afterAll(async () => {
  closeGate();
  for (const id of tenants) {
    await db.journalEntry.deleteMany({ where: { restaurantId: id } });
    await db.supplierPayment.deleteMany({ where: { restaurantId: id } });
    await db.restaurant.deleteMany({ where: { id } });
  }
  await db.$disconnect();
});

describe("ediciones y abonos simultáneos (PostgreSQL)", () => {
  it("dos ediciones a la vez: ninguna da error 500 y el gasto queda con los ítems de una de ellas, cuadrado", async () => {
    const id = await create({ lines: [{ subtotalCents: 100_000 }, { subtotalCents: 50_000 }] });
    const both = Promise.all([
      (async () => {
        const arrived = openGate();
        const p = patch(id, { lines: [{ subtotalCents: 200_000 }, { subtotalCents: 10_000 }] });
        await arrived;
        return p;
      })(),
      (async () => {
        await new Promise((r) => setTimeout(r, 50));
        return patch(id, { lines: [{ subtotalCents: 300_000 }, { subtotalCents: 20_000 }, { subtotalCents: 5_000 }] });
      })(),
    ]);
    // Las dos llegan a la compuerta (antes del arreglo) o la segunda espera el candado (después).
    await new Promise((r) => setTimeout(r, 400));
    closeGate();
    const results = await both;
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    const e = await db.expense.findUniqueOrThrow({ where: { id }, include: { lines: { orderBy: { position: "asc" } } } });
    expect(e.lines.reduce((s, l) => s + l.costCents, 0)).toBe(e.amountCents);
    expect([210_000, 325_000]).toContain(e.amountCents);
  });

  it("edición que baja el total + abono a la vez: lo pagado nunca queda por encima del total a pagar", async () => {
    const id = await create({ amountCents: 1_000_000, dueAt: "2026-10-30T17:00:00.000Z" });
    const arrived = openGate();
    const edit = patch(id, { amountCents: 500_000 });
    await arrived;
    // Con la edición detenida a mitad de camino, entra un abono de 800.000.
    const payment = pay(id, 800_000);
    await new Promise((r) => setTimeout(r, 300));
    closeGate();
    const [edited, paid] = await Promise.all([edit, payment]);
    expect([edited.status, paid.status]).not.toContain(500);
    const e = await db.expense.findUniqueOrThrow({ where: { id } });
    expect(e.paidCents).toBeLessThanOrEqual(e.payableCents);
    // Una de las dos tuvo que rechazarse con su motivo.
    expect([edited.body?.error, paid.body?.error]).toEqual(expect.arrayContaining([expect.stringMatching(/below_paid|exceeds_balance/)]));
  });

  it("lo mismo con un proveedor (el abono pasa por el comprobante de egreso)", async () => {
    const supplierId = (await db.supplier.create({ data: { restaurantId: scope.restaurantId, name: `Prov ${randomUUID()}` } })).id;
    const id = await create({ amountCents: 1_000_000, supplierId, dueAt: "2026-10-30T17:00:00.000Z" });
    const arrived = openGate();
    const edit = patch(id, { amountCents: 500_000 });
    await arrived;
    const payment = pay(id, 800_000);
    await new Promise((r) => setTimeout(r, 300));
    closeGate();
    const [edited, paid] = await Promise.all([edit, payment]);
    expect([edited.status, paid.status]).not.toContain(500);
    const e = await db.expense.findUniqueOrThrow({ where: { id } });
    expect(e.paidCents).toBeLessThanOrEqual(e.payableCents);
  });

  it("dos abonos a la vez a un gasto sin proveedor: no se pierde ninguno ni se paga de más", async () => {
    const id = await create({ amountCents: 1_000_000, dueAt: "2026-10-30T17:00:00.000Z" });
    const results = await Promise.all([pay(id, 600_000), pay(id, 600_000)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 400]);
    const e = await db.expense.findUniqueOrThrow({ where: { id }, include: { payments: true } });
    expect(e.paidCents).toBe(600_000);
    expect(e.payments.reduce((s, p) => s + p.amountCents, 0)).toBe(600_000);
  });

  it("dos corridas del cron a la vez no duplican la copia de una plantilla", async () => {
    const tpl = await create({ amountCents: 300_000, recurring: true, recurringDay: 15 });
    await db.expense.update({ where: { id: tpl }, data: { createdAt: new Date("2026-10-01T12:00:00Z") } });
    vi.stubEnv("CRON_SECRET", "s");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-16T12:00:00Z"));
    try {
      const run = () => runRecurring(new Request("http://localhost/api/cron/recurring-expenses", { method: "POST", headers: { "x-cron-secret": "s" } }));
      const res = await Promise.all([run(), run(), run()]);
      expect(res.map((r) => r.status)).toEqual([200, 200, 200]);
    } finally {
      vi.useRealTimers();
    }
    expect(await db.expense.count({ where: { templateId: tpl } })).toBe(1);
  });
});
