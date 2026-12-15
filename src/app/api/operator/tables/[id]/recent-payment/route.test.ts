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

beforeEach(() => {
  vi.clearAllMocks();
  m.getTranslations.mockResolvedValue((key: string) => key);
  m.active.mockResolvedValue("rest-a");
  m.tableFind.mockResolvedValue({ id: "table-1", restaurantId: "rest-a" });
  m.orderFindFirst.mockResolvedValue(paidOrder);
});

it("sin sesión devuelve 401", async () => {
  m.auth.mockResolvedValue(null);
  const res = await GET(new Request("http://localhost"), params("table-1"));
  expect(res.status).toBe(401);
});

it("mesa de otro restaurante devuelve 403", async () => {
  m.auth.mockResolvedValue({ user: { role: "operator" } });
  m.tableFind.mockResolvedValue({ id: "table-1", restaurantId: "other" });
  const res = await GET(new Request("http://localhost"), params("table-1"));
  expect(res.status).toBe(403);
});

it("cuenta pagada devuelve el detalle serializado", async () => {
  m.auth.mockResolvedValue({ user: { role: "terminal" } });
  const res = await GET(new Request("http://localhost"), params("table-1"));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.orderId).toBe("order-1");
  expect(body.shortCode).toBe("XY12AB");
  expect(m.orderFindFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({ tableId: "table-1", restaurantId: "rest-a" }),
    }),
  );
});