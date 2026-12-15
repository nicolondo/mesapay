import { beforeEach, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  auth: vi.fn(),
  active: vi.fn(),
  tableFind: vi.fn(),
  orderFindFirst: vi.fn(),
  getTranslations: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/auth", () => ({ auth: m.auth }));
vi.mock("@/lib/activeRestaurant", () => ({ getActiveRestaurantId: m.active }));
vi.mock("@/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("next-intl/server", () => ({
  getTranslations: m.getTranslations,
}));
vi.mock("@/lib/billing/countries", () => ({
  getCurrencyForCountry: async () => "COP",
}));
vi.mock("@/lib/db", () => ({
  db: {
    table: { findUnique: m.tableFind },
    order: { findFirst: m.orderFindFirst },
  },
}));

import { GET } from "./route";

const params = (id: string) => ({ params: Promise.resolve({ id }) });

const paidOrder = {
  id: "order-1",
  shortCode: "XY12AB",
  subtotalCents: 10_000,
  discountCents: 0,
  taxCents: 0,
  tipCents: 0,
  totalCents: 10_000,
  items: [],
  payments: [],
  simpleInvoice: null,
  restaurant: { country: "CO", invoicePrefix: null },
};

const url = (tableId: string, orderId?: string) =>
  new Request(
    `http://localhost/api/operator/tables/${tableId}/recent-payment${
      orderId ? `?orderId=${encodeURIComponent(orderId)}` : ""
    }`,
  );

beforeEach(() => {
  vi.clearAllMocks();
  m.getTranslations.mockResolvedValue((key: string) => key);
  m.active.mockResolvedValue("rest-a");
  m.tableFind.mockResolvedValue({ id: "table-1", restaurantId: "rest-a" });
  m.orderFindFirst.mockResolvedValue(paidOrder);
});

it("sin sesión devuelve 401", async () => {
  m.auth.mockResolvedValue(null);
  const res = await GET(url("table-1", "order-1"), params("table-1"));
  expect(res.status).toBe(401);
});

it("sin orderId devuelve 400", async () => {
  m.auth.mockResolvedValue({ user: { role: "operator" } });
  const res = await GET(url("table-1"), params("table-1"));
  expect(res.status).toBe(400);
});

it("mesa de otro restaurante devuelve 403", async () => {
  m.auth.mockResolvedValue({ user: { role: "operator" } });
  m.tableFind.mockResolvedValue({ id: "table-1", restaurantId: "other" });
  const res = await GET(url("table-1", "order-1"), params("table-1"));
  expect(res.status).toBe(403);
});

it("orden inexistente o de otra mesa devuelve 404", async () => {
  m.auth.mockResolvedValue({ user: { role: "operator" } });
  m.orderFindFirst.mockResolvedValue(null);
  const res = await GET(url("table-1", "order-x"), params("table-1"));
  expect(res.status).toBe(404);
});

it("cuenta pagada devuelve el detalle y exige orderId en la consulta", async () => {
  m.auth.mockResolvedValue({ user: { role: "terminal" } });
  const res = await GET(url("table-1", "order-1"), params("table-1"));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.orderId).toBe("order-1");
  expect(body.payments.every((p: { paidByLabel: unknown }) => p.paidByLabel == null)).toBe(
    true,
  );
  expect(m.orderFindFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        id: "order-1",
        tableId: "table-1",
        restaurantId: "rest-a",
        status: "paid",
      },
    }),
  );
});

it("operador recibe paidByLabel cuando aplica", async () => {
  m.auth.mockResolvedValue({ user: { role: "operator" } });
  m.orderFindFirst.mockResolvedValue({
    ...paidOrder,
    payments: [
      {
        id: "p1",
        method: "kushki_card",
        status: "approved",
        amountCents: 10_000,
        tipCents: 0,
        settledAt: new Date(),
        createdAt: new Date(),
        splitOfCount: null,
        collectedByUserId: null,
        collectedBy: null,
        kushkiTransactions: [{ cardHolderName: "Ana" }],
      },
    ],
  });
  const res = await GET(url("table-1", "order-1"), params("table-1"));
  const body = await res.json();
  expect(body.payments[0]?.paidByLabel).toBe("Ana");
});