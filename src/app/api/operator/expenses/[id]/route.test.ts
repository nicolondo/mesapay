// Editar un gasto: los impuestos se recalculan en el servidor, la foto de
// «IVA descontable» no se reescribe, no se puede bajar el total a pagar por
// debajo de lo ya abonado, y la cuenta del gasto por fin se guarda.
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  findUnique: vi.fn(),
  update: vi.fn(),
  restaurantFind: vi.fn(),
  retDelete: vi.fn(),
  retCreate: vi.fn(),
  concepts: vi.fn(),
  numberPending: vi.fn(),
  lineDelete: vi.fn(),
  lineCreate: vi.fn(),
}));
vi.mock("@/lib/erp/expenseNumber", () => ({ numberPendingExpenses: m.numberPending }));
vi.mock("@/lib/secureApi", () => ({ secureApi: (h: unknown) => h }));
vi.mock("@/lib/erp/access", () => ({
  getErpContext: async () => ({ restaurantId: "r1" }),
  isDenied: () => false,
}));
vi.mock("@/lib/erp/ledger", () => ({
  loadAccountIndex: async () =>
    new Map(["236505", "514505"].map((c) => [c, { id: c, postable: true, active: true }])),
}));
vi.mock("@/lib/db", () => {
  const tx = {
    // La edición bloquea la fila del gasto (FOR UPDATE) y lee bajo el candado.
    $queryRaw: async () => [{ id: "e1" }],
    $executeRaw: async () => 0,
    expense: { update: m.update, findUniqueOrThrow: (...a: unknown[]) => m.findUnique(...a) },
    restaurant: { findUnique: (...a: unknown[]) => m.restaurantFind(...a) },
    expenseRetention: { deleteMany: m.retDelete, createMany: m.retCreate },
    expenseLine: { deleteMany: m.lineDelete, createMany: m.lineCreate },
    // Dentro de la transacción, el cálculo usa SU conexión (no otra del pool).
    retentionConcept: { findMany: (...a: unknown[]) => m.concepts(...a) },
    ledgerAccount: {
      findMany: async (args: { where: { code: { in: string[] } } }) =>
        args.where.code.in.filter((c) => ["236505", "514505"].includes(c)).map((code) => ({ code, type: code.startsWith("5") ? "gasto" : "pasivo", active: true })),
    },
    costCenter: { count: async () => 0 },
  };
  return {
    db: {
      expense: { findUnique: m.findUnique },
      supplier: { findUnique: async () => ({ restaurantId: "r1" }) },
      restaurant: { findUnique: m.restaurantFind },
      retentionConcept: { findMany: m.concepts },
      costCenter: { findFirst: async () => null },
      // Las cuentas de los ítems: del plan, activas y de gasto.
      ledgerAccount: {
        findMany: async (args: { where: { code: { in: string[] } } }) =>
          args.where.code.in.filter((c) => ["236505", "514505"].includes(c)).map((code) => ({ code, type: code.startsWith("5") ? "gasto" : "pasivo", active: true })),
      },
      $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
    },
  };
});

import { PATCH } from "./route";

type Handler = (r: Request, c: { params: Promise<{ id: string }> }) => Promise<Response>;
const patch = (body: unknown) =>
  (PATCH as unknown as Handler)(
    new Request("http://x/api/operator/expenses/e1", { method: "PATCH", body: JSON.stringify(body) }),
    { params: Promise.resolve({ id: "e1" }) },
  );

const stored = (over: Record<string, unknown> = {}) => ({
  id: "e1",
  restaurantId: "r1",
  category: "Mantenimiento",
  amountCents: 1_000_000,
  baseCents: 1_000_000,
  discountCents: 0,
  ivaPct: 19,
  ivaCents: 190_000,
  ivaDeductible: true,
  incCents: 0,
  payableCents: 1_150_000,
  paidCents: 0,
  paidAt: null,
  date: new Date("2026-10-10T17:00:00Z"),
  documentDate: null,
  supplierId: "s1",
  recurring: false,
  recurringDay: null,
  accountCode: null,
  costCenterId: null,
  footerDiscountPct: null,
  footerDiscountCents: 0,
  retentions: [
    { id: "l1", conceptId: "serv", kind: "retefuente", name: "Servicios (4%)", rateBps: 400, base: "subtotal", accountCode: "236505", baseCents: 1_000_000, amountCents: 40_000 },
  ],
  // Sin filas de ítems: un gasto anterior se lee como UNA línea implícita.
  lines: [],
  ...over,
});

beforeEach(() => {
  vi.resetAllMocks();
  m.findUnique.mockResolvedValue(stored());
  m.update.mockResolvedValue({ id: "e1", number: 12 });
  m.numberPending.mockResolvedValue(new Map());
  m.restaurantFind.mockResolvedValue({ purchaseIvaDeductible: false });
  m.concepts.mockResolvedValue([
    { id: "serv", restaurantId: "r1", kind: "retefuente", name: "Servicios (4%)", rateBps: 400, base: "subtotal", thresholdUvt: 4, accountCode: "236505", active: true },
  ]);
});

describe("PATCH /api/operator/expenses/[id]", () => {
  it("cambiar la base recalcula IVA y total; el IVA descontable guardado se conserva aunque el comercio ya no descuente", async () => {
    const res = await patch({
      subtotalCents: 2_000_000,
      ivaPct: 19,
      ivaCents: null,
      retentions: [{ conceptId: "serv", amountCents: 80_000 }],
    });
    expect(res.status).toBe(200);
    expect(m.update.mock.calls[0]![0].data).toMatchObject({
      amountCents: 2_000_000,
      ivaCents: 380_000,
      ivaDeductible: true,
      retefuenteCents: 80_000,
      payableCents: 2_300_000,
    });
    expect(m.retDelete).toHaveBeenCalledWith({ where: { expenseId: "e1" } });
    expect(m.retCreate.mock.calls[0]![0].data).toEqual([expect.objectContaining({ expenseId: "e1", conceptId: "serv", amountCents: 80_000 })]);
  });

  it("cambiar sólo la categoría no toca montos ni retenciones", async () => {
    await patch({ category: "Reparaciones" });
    const data = m.update.mock.calls[0]![0].data;
    expect(data.category).toBe("Reparaciones");
    expect(data.payableCents).toBeUndefined();
    expect(m.retDelete).not.toHaveBeenCalled();
  });

  it("no se puede bajar el total a pagar por debajo de lo abonado", async () => {
    m.findUnique.mockResolvedValue(stored({ paidCents: 1_150_000, paidAt: new Date("2026-10-10T17:00:00Z") }));
    const res = await patch({ subtotalCents: 500_000, ivaPct: 0, ivaCents: null, retentions: [] });
    expect(await res.json()).toEqual({ error: "below_paid" });
    expect(m.update).not.toHaveBeenCalled();
  });

  it("subir el total de un gasto pagado lo vuelve a dejar con saldo (paidAt → null)", async () => {
    m.findUnique.mockResolvedValue(stored({ paidCents: 1_150_000, paidAt: new Date("2026-10-10T17:00:00Z") }));
    await patch({ subtotalCents: 1_100_000, ivaPct: 19, ivaCents: null, retentions: [{ conceptId: "serv", amountCents: 44_000 }] });
    expect(m.update.mock.calls[0]![0].data).toMatchObject({ payableCents: 1_265_000, paidAt: null });
  });

  it("quitar el proveedor de un gasto con IVA se rechaza", async () => {
    expect(await (await patch({ supplierId: null })).json()).toEqual({ error: "supplier_required" });
  });

  it("un gasto viejo SIN IVA que ahora lo lleva toma la configuración vigente del comercio", async () => {
    m.findUnique.mockResolvedValue(stored({ baseCents: 0, ivaPct: 0, ivaCents: 0, ivaDeductible: false, payableCents: 0, amountCents: 500_000, retentions: [] }));
    m.restaurantFind.mockResolvedValue({ purchaseIvaDeductible: true });
    await patch({ subtotalCents: 500_000, ivaPct: 19, ivaCents: null, retentions: [] });
    expect(m.update.mock.calls[0]![0].data).toMatchObject({ ivaDeductible: true, amountCents: 500_000, payableCents: 595_000 });
  });

  it("la cuenta del gasto y el vencimiento ahora sí se guardan al editar", async () => {
    await patch({ accountCode: "514505", dueAt: "2026-11-30T17:00:00.000Z" });
    expect(m.update.mock.calls[0]![0].data).toMatchObject({ accountCode: "514505", dueAt: new Date("2026-11-30T17:00:00.000Z") });
    // La cuenta vive en el ítem: el gasto de una línea la guarda en su línea.
    expect(m.lineCreate.mock.calls[0]![0].data).toEqual([expect.objectContaining({ position: 0, accountCode: "514505", costCents: 1_000_000 })]);
  });

  it("una cuenta que no está en el plan del comercio se rechaza (no se inventa una cuenta)", async () => {
    const res = await patch({ accountCode: "999999" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "line_account_not_found" });
    expect(m.update).not.toHaveBeenCalled();
  });

  it("un gasto de varios ítems no acepta montos de UNA línea (ambiguo): pide la lista de ítems", async () => {
    const line = (position: number, costCents: number) => ({
      position, description: null, accountCode: null, costCenterId: null, subtotalCents: costCents, discountPct: null,
      discountCents: 0, orderDiscountCents: 0, baseCents: costCents, ivaPct: 19, ivaCents: Math.round(costCents * 0.19), incCents: 0, costCents,
    });
    m.findUnique.mockResolvedValue(stored({ lines: [line(0, 600_000), line(1, 400_000)] }));
    const res = await patch({ subtotalCents: 2_000_000 });
    expect(await res.json()).toEqual({ error: "lines_required" });
    // Cambiar sólo las retenciones sí: los ítems guardados se conservan.
    const ok = await patch({ retentions: [] });
    expect(ok.status).toBe(200);
    expect(m.lineCreate.mock.calls[0]![0].data.map((l: { costCents: number }) => l.costCents)).toEqual([600_000, 400_000]);
  });

  it("editar no cambia el consecutivo; una plantilla que pasa a gasto normal recibe el suyo en la misma transacción", async () => {
    await patch({ category: "Mantenimiento nevera" });
    expect(m.update.mock.calls[0]![0].data).not.toHaveProperty("number");
    expect(m.numberPending).not.toHaveBeenCalled();

    m.findUnique.mockResolvedValue(stored({ recurring: true, recurringDay: 5 }));
    m.update.mockResolvedValue({ id: "e1", number: null });
    m.numberPending.mockResolvedValue(new Map([["e1", 74]]));
    const res = await patch({ recurring: false, recurringDay: null });
    expect(res.status).toBe(200);
    expect(m.numberPending).toHaveBeenCalledTimes(1);
    expect(((await res.json()) as { expense: { number: number } }).expense.number).toBe(74);
  });
});
