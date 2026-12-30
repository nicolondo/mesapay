import { readCents } from "../src/lib/erp/ledgerCents";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { POST as createExpense } from "../src/app/api/operator/expenses/route";
import { PATCH as patchExpense } from "../src/app/api/operator/expenses/[id]/route";
import { POST as payExpense } from "../src/app/api/operator/expenses/[id]/payments/route";
import { POST as runRecurring } from "../src/app/api/cron/recurring-expenses/route";
import { ensureChartOfAccounts } from "../src/lib/erp/ledger";
import { lockSupplierDocument } from "../src/lib/erp/duplicateDocuments";
import { lockSupplierPayables } from "../src/lib/erp/supplierPayables";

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
/** Compuerta de UN solo uso: detiene la próxima llamada (antes de la transacción o del candado). */
const once = vi.hoisted(() => ({
  supplierOwned: null as null | { arrived: () => void; release: Promise<void> },
  lockExpenseRow: null as null | { arrived: () => void; release: Promise<void> },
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
    // La edición lee el gasto FUERA de la transacción y después revisa el
    // proveedor: acá se detiene, para que otra transacción cambie el gasto.
    supplierOwned: async (...a: Parameters<typeof actual.supplierOwned>) => {
      const g = once.supplierOwned;
      if (g) {
        once.supplierOwned = null;
        g.arrived();
        await g.release;
      }
      return actual.supplierOwned(...a);
    },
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
vi.mock("../src/lib/erp/expenseLocks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/erp/expenseLocks")>();
  return {
    ...actual,
    // El abono sin proveedor ya decidió su camino: acá, antes de bloquear la fila, se detiene.
    lockExpenseRow: async (...a: Parameters<typeof actual.lockExpenseRow>) => {
      const g = once.lockExpenseRow;
      if (g) {
        once.lockExpenseRow = null;
        g.arrived();
        await g.release;
      }
      return actual.lockExpenseRow(...a);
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
function stopOnce(key: keyof typeof once) {
  let arrived!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((r) => (arrived = r));
  const released = new Promise<void>((r) => (release = r));
  once[key] = { arrived, release: released };
  return { reached, release };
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
    const e = await readCents(db.expense.findUniqueOrThrow({ where: { id }, include: { lines: { orderBy: { position: "asc" } } } }));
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
    const e = await readCents(db.expense.findUniqueOrThrow({ where: { id } }));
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
    const e = await readCents(db.expense.findUniqueOrThrow({ where: { id } }));
    expect(e.paidCents).toBeLessThanOrEqual(e.payableCents);
  });

  it("dos abonos a la vez a un gasto sin proveedor: no se pierde ninguno ni se paga de más", async () => {
    const id = await create({ amountCents: 1_000_000, dueAt: "2026-10-30T17:00:00.000Z" });
    const results = await Promise.all([pay(id, 600_000), pay(id, 600_000)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 400]);
    const e = await readCents(db.expense.findUniqueOrThrow({ where: { id }, include: { payments: true } }));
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

  it("N1: la edición decide sus candados con datos frescos (el número cambió entre la lectura y la transacción): sin interbloqueo", async () => {
    const s1 = (await db.supplier.create({ data: { restaurantId: scope.restaurantId, name: `S1 ${randomUUID()}` } })).id;
    const s2 = (await db.supplier.create({ data: { restaurantId: scope.restaurantId, name: `S2 ${randomUUID()}` } })).id;
    const fe1 = `FE-${randomUUID().slice(0, 6)}`;
    const fe2 = `${fe1}-B`;
    const id = await create({ amountCents: 400_000, supplierId: s1, documentType: "e_invoice", documentNumber: fe1, dueAt: "2026-10-30T17:00:00.000Z" });
    // A (cambiar de proveedor) lee el gasto y se detiene antes de su transacción.
    const pre = stopOnce("supplierOwned");
    const a = patch(id, { supplierId: s2 });
    await pre.reached;
    // Mientras tanto B cambia el número del documento y confirma.
    expect((await patch(id, { documentNumber: fe2 })).status).toBe(200);
    // A sigue; dentro de su transacción (con sus candados) se detiene otra vez…
    const arrivedInside = openGate();
    pre.release();
    await arrivedInside;
    // …y C toma el documento nuevo y luego las cuentas por pagar de S2 (el
    // orden de todos: 1 → 2), como una nota crédito de ese proveedor.
    const c = db.$transaction(async (tx) => {
      await lockSupplierDocument(tx, scope.restaurantId, fe2);
      await lockSupplierPayables(tx, scope.restaurantId, s2);
      return "ok";
    }, { timeout: 15_000, maxWait: 10_000 });
    await new Promise((r) => setTimeout(r, 300));
    closeGate();
    const [edited, other] = await Promise.allSettled([a, c]);
    expect(edited.status).toBe("fulfilled");
    expect(edited.status === "fulfilled" && edited.value.status).toBe(200);
    expect(other).toEqual({ status: "fulfilled", value: "ok" });
    expect(await db.expense.findUniqueOrThrow({ where: { id }, select: { supplierId: true, documentNumber: true } })).toEqual({ supplierId: s2, documentNumber: fe2 });
  });

  it("N2: un abono que eligió el camino «sin proveedor» y el gasto recibió proveedor entre tanto: va por el comprobante de egreso", async () => {
    const s1 = (await db.supplier.create({ data: { restaurantId: scope.restaurantId, name: `S1 ${randomUUID()}` } })).id;
    const id = await create({ amountCents: 1_000_000, dueAt: "2026-10-30T17:00:00.000Z" });
    const stop = stopOnce("lockExpenseRow");
    const payment = pay(id, 300_000);
    await stop.reached;
    // Mientras el abono espera, el gasto pasa a tener proveedor.
    expect((await patch(id, { supplierId: s1 })).status).toBe(200);
    stop.release();
    const paid = await payment;
    expect(paid.status).toBe(201);
    const rows = await readCents(db.expensePayment.findMany({ where: { expenseId: id } }));
    expect(rows).toHaveLength(1);
    // Con proveedor, todo abono es un comprobante de egreso del proveedor.
    expect(rows[0]!.supplierPaymentId).not.toBeNull();
    expect((await readCents(db.expense.findUniqueOrThrow({ where: { id } }))).paidCents).toBe(300_000);
  });

  it("la base de datos interrumpe una transacción (interbloqueo): la ruta reintenta y, si no puede, responde 409 controlado", async () => {
    const id = await create({ amountCents: 200_000 });
    const target = db as unknown as { $transaction: (...x: unknown[]) => unknown };
    const original = target.$transaction;
    const real = original.bind(db);
    let failures = 2;
    const deadlock = Object.assign(new Error("deadlock detected"), { code: "P2034" });
    target.$transaction = (...args: unknown[]) => {
      if (failures-- > 0) return Promise.reject(deadlock);
      return real(...args);
    };
    try {
      expect((await patch(id, { amountCents: 250_000 })).status).toBe(200);
      failures = 99;
      const busy = await patch(id, { amountCents: 260_000 });
      expect(busy).toEqual({ status: 409, body: { error: "expense_busy" } });
      const busyPay = await pay(id, 1_000);
      expect(busyPay).toEqual({ status: 409, body: { error: "expense_busy" } });
    } finally {
      target.$transaction = original;
    }
    expect((await readCents(db.expense.findUniqueOrThrow({ where: { id } }))).amountCents).toBe(250_000);
  });
});

describe("el camino normal no cambia (edición, abono y copia recurrente)", () => {
  it("una edición, un abono con proveedor y uno sin proveedor dan los importes y comprobantes de siempre", async () => {
    const s1 = (await db.supplier.create({ data: { restaurantId: scope.restaurantId, name: `N ${randomUUID()}` } })).id;
    const id = await create({ subtotalCents: 100_000_000, ivaPct: 19, supplierId: s1, dueAt: "2026-10-30T17:00:00.000Z" });
    const edited = await patch(id, { subtotalCents: 120_000_000, ivaPct: 19 });
    expect(edited.status).toBe(200);
    expect(await readCents(db.expense.findUniqueOrThrow({ where: { id } }))).toMatchObject({ baseCents: 120_000_000, ivaCents: 22_800_000, amountCents: 120_000_000, payableCents: 142_800_000 });
    expect((await pay(id, 42_800_000)).status).toBe(201);
    const withSupplier = await readCents(db.expensePayment.findMany({ where: { expenseId: id } }));
    expect(withSupplier.map((p) => [p.amountCents, p.supplierPaymentId != null])).toEqual([[42_800_000, true]]);
    const plain = await create({ amountCents: 500_000, dueAt: "2026-10-30T17:00:00.000Z" });
    expect((await pay(plain, 500_000)).status).toBe(201);
    expect(await readCents(db.expense.findUniqueOrThrow({ where: { id: plain } }))).toMatchObject({ paidCents: 500_000, paidAt: expect.any(Date) });
    expect((await readCents(db.expensePayment.findMany({ where: { expenseId: plain } }))).map((p) => [p.amountCents, p.supplierPaymentId])).toEqual([[500_000, null]]);
  });
});

