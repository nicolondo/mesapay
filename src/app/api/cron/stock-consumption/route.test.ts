import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakePaymentsDb } from "@/test/fakePaymentsDb";

/**
 * El barrido de 30 minutos (timer `mesapay-stock-consumption`, docs/cron/):
 * los cobros con proveedor que siguen pendientes pasan a conciliación, salvo
 * el datáfono Kushki que NUNCA se envió al equipo: esa es una solicitud (se
 * cancela o la reemplaza el cobro), no plata en vuelo.
 */

const h = vi.hoisted(() => ({
  fake: null as unknown as ReturnType<typeof import("@/test/fakePaymentsDb").createFakePaymentsDb>,
}));

vi.mock("@/lib/db", () => ({
  db: {
    payment: {
      findMany: (a: never) => h.fake.tx.payment.findMany(a),
      count: (a: never) => h.fake.tx.payment.count(a),
    },
    financialOperation: {
      findMany: (a: never) => h.fake.tx.financialOperation.findMany(a),
    },
    crmMcpCode: { deleteMany: vi.fn() },
    crmMcpToken: { deleteMany: vi.fn() },
    crmMcpGrant: { deleteMany: vi.fn() },
    crmMcpClient: { deleteMany: vi.fn() },
    rateLimitBucket: { deleteMany: vi.fn(async () => ({ count: 0 })) },
    rappiOrder: { updateMany: vi.fn(async () => ({ count: 0 })) },
    rappiEvent: { updateMany: vi.fn(async () => ({ count: 0 })) },
    platformEvent: { deleteMany: vi.fn(async () => ({ count: 0 })) },
    $transaction: (cb: never) => h.fake.$transaction(cb),
  },
}));
vi.mock("@/lib/erp/consumption", () => ({ sweepUnconsumedOrders: async () => ({ consumed: 0 }) }));
// El barrido de Bre-B consulta a Kushki: acá sólo importa que corra (y que
// un fallo suyo no tumbe el resto del cron).
const breBSweep = vi.hoisted(() => vi.fn(async () => ({ checked: 2, resolved: 1 })));
vi.mock("@/lib/payments/breB/service", () => ({ sweepBreBCharges: breBSweep }));
vi.mock("@/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/activeRestaurant", () => ({ getActiveContext: async () => null }));

import { db } from "@/lib/db";
import { POST } from "./route";

it("retira originales Rappi antiguos sin borrar el registro de recepción", async () => {
  await sweep();
  expect(db.rappiEvent.updateMany).toHaveBeenCalledWith({
    where: { rawEnc: { not: null }, receivedAt: { lt: expect.any(Date) } }, data: { rawEnc: null },
  });
});
const NOW = Date.now();
const OLD = new Date(NOW - 45 * 60_000);
const RECENT = new Date(NOW - 5 * 60_000);

async function sweep() {
  const res = await POST(
    new Request("http://localhost/api/cron/stock-consumption", {
      method: "POST",
      headers: { host: "localhost", "x-cron-secret": "s3cret" },
    }),
  );
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

beforeEach(() => {
  vi.stubEnv("CRON_SECRET", "s3cret");
  h.fake = createFakePaymentsDb({
    order: { id: "order-1", subtotalCents: 1_000_000 },
    payments: [
      { id: "smart-unsent", method: "kushki_card_terminal", status: "pending", amountCents: 100, createdAt: OLD },
      { id: "smart-sent", method: "kushki_card_terminal", status: "pending", amountCents: 100, createdAt: OLD },
      { id: "smart-ref", method: "kushki_card_terminal", status: "pending", amountCents: 100, providerRef: "mock-1", createdAt: OLD },
      { id: "pse-old", method: "kushki_pse", status: "pending", amountCents: 100, createdAt: OLD },
      { id: "card-old", method: "kushki_card", status: "pending", amountCents: 100, createdAt: OLD },
      { id: "pse-new", method: "kushki_pse", status: "pending", amountCents: 100, createdAt: RECENT },
      { id: "cash-old", method: "cash", status: "pending", amountCents: 100, createdAt: OLD },
      { id: "ext-old", method: "external_terminal", status: "pending", amountCents: 100, createdAt: OLD },
      { id: "breb-old", method: "kushki_bre_b", status: "pending", amountCents: 100, createdAt: OLD },
    ],
    financialOperations: [{ key: "terminal:smart-sent", paymentId: "smart-sent", status: "completed", createdAt: OLD }],
  });
});

describe("cron stock-consumption: pendientes viejos con proveedor a conciliación", () => {
  it("marca lo que puede tener plata en vuelo y deja las solicitudes en paz", async () => {
    const { status } = await sweep();
    expect(status).toBe(200);
    const flagged = h.fake.state.payments.filter((p) => p.reconciliationRequired).map((p) => p.id).sort();
    expect(flagged).toEqual(["breb-old", "card-old", "pse-old", "smart-ref", "smart-sent"]);
  });

  it("corre el barrido de Bre-B y un fallo suyo no tumba el resto", async () => {
    const ok = await sweep();
    expect(ok.json.breB).toEqual({ checked: 2, resolved: 1 });
    breBSweep.mockRejectedValueOnce(new Error("kushki down"));
    const failed = await sweep();
    expect(failed.status).toBe(200);
    expect(failed.json.breB).toEqual({ checked: 0, resolved: 0 });
  });

  it("un datáfono Kushki que nunca se envió no aparece como «Requiere revisión»", async () => {
    await sweep();
    expect(h.fake.payment("smart-unsent")).toMatchObject({ status: "pending", reconciliationRequired: false });
  });

  it("sin el secreto, no hace nada", async () => {
    const res = await POST(new Request("http://localhost/api/cron/stock-consumption", { method: "POST", headers: { host: "localhost" } }));
    expect(res.status).toBe(401);
    expect(h.fake.state.payments.some((p) => p.reconciliationRequired)).toBe(false);
  });
});

it("purges expired codes, old rotations and old revocations, and only orphaned clients", async () => {
  const now = Date.now();
  await sweep();
  expect(db.crmMcpCode.deleteMany).toHaveBeenCalledWith({ where: { expiresAt: { lte: expect.any(Date) } } });
  const cutoff90 = vi.mocked(db.crmMcpToken.deleteMany).mock.lastCall?.[0]?.where?.rotatedAt as { lt: Date };
  expect(cutoff90.lt.getTime()).toBeGreaterThanOrEqual(now - 90 * 86400_000);
  expect(cutoff90.lt.getTime()).toBeLessThanOrEqual(Date.now() - 90 * 86400_000);
  expect(db.crmMcpToken.deleteMany).toHaveBeenCalledWith({ where: { rotatedAt: cutoff90 } });
  expect(db.crmMcpGrant.deleteMany).toHaveBeenCalledWith({ where: { revokedAt: cutoff90 } });
  const where = vi.mocked(db.crmMcpClient.deleteMany).mock.lastCall?.[0]?.where;
  expect(where).toMatchObject({ grants: { none: {} } });
  const cutoff = Number((where?.createdAt as { lt: Date }).lt);
  expect(cutoff).toBeGreaterThanOrEqual(now - 30 * 86400_000);
  expect(cutoff).toBeLessThanOrEqual(Date.now() - 30 * 86400_000);
});
