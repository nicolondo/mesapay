// Gastos recurrentes: la copia del mes hereda la cuenta del PUC y el centro
// de costos de la plantilla (antes caía en la cuenta que adivina la
// categoría y sin centro), y si el cron no corrió el día exacto, el gasto
// del mes se recupera en la próxima corrida del mismo mes.
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ findMany: vi.fn(), create: vi.fn(), numberPending: vi.fn(), lineCreate: vi.fn() }));
vi.mock("@/lib/db", () => {
  const tx = {
    // Candado de la plantilla y nueva revisión de la copia del mes, bajo candado.
    $executeRaw: async () => 0,
    expense: { create: m.create, count: async () => 0 },
    expenseLine: { createMany: m.lineCreate },
  };
  return {
    db: {
      expense: { findMany: m.findMany, create: m.create },
      $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
    },
  };
});
vi.mock("@/lib/secureApi", () => ({ secureApi: (h: unknown) => h }));
// La copia es un gasto: recibe su consecutivo en la misma transacción.
vi.mock("@/lib/erp/expenseNumber", () => ({ numberPendingExpenses: m.numberPending }));

import { POST } from "./route";
import { materializeRecurring, recurringCopyDate } from "@/lib/erp/accounting";

const template = (over: Record<string, unknown> = {}) => ({
  id: "t1",
  restaurantId: "r1",
  category: "Arriendo",
  description: "Local",
  amountCents: 3_000_000,
  supplierId: "s1",
  accountCode: "51201001",
  costCenterId: "cc-cocina",
  recurringDay: 5,
  createdAt: new Date("2026-09-01T12:00:00Z"),
  restaurant: { enabledModules: ["accounting"] },
  copies: [],
  ...over,
});

const call = () =>
  (POST as unknown as (r: Request) => Promise<Response>)(
    new Request("http://x/api/cron/recurring-expenses", { method: "POST", headers: { "x-cron-secret": "s" } }),
  );

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("CRON_SECRET", "s");
  m.create.mockResolvedValue({});
  m.numberPending.mockResolvedValue(new Map());
});

describe("cron de gastos recurrentes", () => {
  it("la copia hereda cuenta y centro de costos, con fecha del día de la plantilla", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-05T10:30:00Z"));
    m.findMany.mockResolvedValue([template()]);
    const res = await call();
    expect(await res.json()).toMatchObject({ created: 1 });
    expect(m.numberPending).toHaveBeenCalledWith(expect.anything(), "r1");
    expect(m.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        restaurantId: "r1",
        amountCents: 3_000_000,
        accountCode: "51201001",
        costCenterId: "cc-cocina",
        supplierId: "s1",
        templateId: "t1",
        date: new Date("2026-10-05T17:00:00Z"),
      }),
    });
    vi.useRealTimers();
  });

  it("si el cron no corrió el día 5, la corrida del 8 crea la copia fechada el 5", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-08T10:30:00Z"));
    m.findMany.mockResolvedValue([template(), template({ id: "t2", copies: [{ id: "c" }] })]);
    const res = await call();
    expect(await res.json()).toMatchObject({ created: 1 });
    expect(m.create.mock.calls[0]![0].data).toMatchObject({ templateId: "t1", date: new Date("2026-10-05T17:00:00Z") });
    vi.useRealTimers();
  });
});

describe("cron: plantillas con impuestos", () => {
  it("la copia repite base e IVA y RECALCULA la retención con la UVT del año de la copia", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-05T10:30:00Z"));
    m.findMany.mockResolvedValue([
      template({
        amountCents: 300_000_000,
        baseCents: 300_000_000,
        discountCents: 0,
        ivaPct: 19,
        ivaCents: 57_000_000,
        ivaDeductible: true,
        incCents: 0,
        payableCents: 346_500_000,
        documentType: "e_invoice",
        restaurant: { enabledModules: ["accounting"], accountingConfig: { uvtCents: 5_237_400 } },
        retentions: [
          {
            id: "l1",
            conceptId: "arr",
            kind: "retefuente",
            name: "Arrendamientos (3,5%)",
            rateBps: 350,
            base: "subtotal",
            accountCode: "236505",
            baseCents: 300_000_000,
            amountCents: 10_500_000,
            concept: { id: "arr", kind: "retefuente", name: "Arrendamientos (3,5%)", rateBps: 350, base: "subtotal", thresholdUvt: 27, accountCode: "236505", active: true },
          },
        ],
      }),
    ]);
    await call();
    const data = m.create.mock.calls[0]![0].data;
    expect(data).toMatchObject({
      amountCents: 300_000_000,
      ivaCents: 57_000_000,
      ivaDeductible: true,
      retefuenteCents: 10_500_000,
      payableCents: 346_500_000,
      documentType: "e_invoice",
      templateId: "t1",
    });
    expect(data.retentions.create).toEqual([expect.objectContaining({ conceptId: "arr", amountCents: 10_500_000 })]);
    vi.useRealTimers();
  });
});

describe("materializeRecurring", () => {
  const today = new Date("2026-10-08T10:30:00Z");
  it("toca las plantillas cuyo día ya llegó este mes y no tienen copia", () => {
    expect(
      materializeRecurring(
        [
          { id: "a", recurringDay: 8, createdAt: new Date("2026-01-01") },
          { id: "b", recurringDay: 3, createdAt: new Date("2026-01-01") },
          { id: "c", recurringDay: 9, createdAt: new Date("2026-01-01") },
          { id: "d", recurringDay: 2, createdAt: new Date("2026-01-01") },
        ],
        new Set(["d"]),
        today,
      ),
    ).toEqual(["a", "b"]);
  });

  it("una plantilla creada después de su día de este mes arranca el mes siguiente", () => {
    expect(
      materializeRecurring([{ id: "a", recurringDay: 3, createdAt: new Date("2026-10-06T15:00:00Z") }], new Set(), today),
    ).toEqual([]);
    // Creada el mismo día de su fecha: sí cuenta ese mes.
    expect(
      materializeRecurring([{ id: "a", recurringDay: 8, createdAt: new Date("2026-10-08T09:00:00Z") }], new Set(), today),
    ).toEqual(["a"]);
  });

  it("la copia se fecha a mediodía de Colombia de su día", () => {
    expect(recurringCopyDate(today, 3).toISOString()).toBe("2026-10-03T17:00:00.000Z");
  });
});
