import { beforeEach, expect, it, vi } from "vitest";

/**
 * Sin base de datos: roles, parámetros y cabeceras. La regla de qué cuenta
 * se entrega (recién pagada desde el celular, última de la mesa, mismo
 * comercio) se prueba contra Postgres en
 * `integration/phone-paid-detail-route.test.ts`.
 */
const m = vi.hoisted(() => ({
  auth: vi.fn(),
  active: vi.fn(),
  tableFind: vi.fn(),
  orderFindFirst: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/auth", () => ({ auth: m.auth }));
vi.mock("@/lib/activeRestaurant", () => ({ getActiveRestaurantId: m.active }));
vi.mock("@/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("next-intl/server", () => ({ getTranslations: async () => (key: string) => key }));
vi.mock("@/lib/billing/countries", () => ({ getCurrencyForCountry: async () => "COP" }));
vi.mock("@/lib/db", () => ({
  db: { table: { findUnique: m.tableFind }, order: { findFirst: m.orderFindFirst } },
}));

import { GET } from "./route";

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const url = (tableId: string, orderId?: string) =>
  new Request(
    `http://localhost/api/operator/tables/${tableId}/recent-payment${orderId ? `?orderId=${orderId}` : ""}`,
  );

beforeEach(() => {
  vi.clearAllMocks();
  m.active.mockResolvedValue("rest-a");
  m.tableFind.mockResolvedValue({ id: "table-1", restaurantId: "rest-a" });
  m.orderFindFirst.mockResolvedValue(null);
});

it.each([null, "kitchen", "bar", "comercial", "customer"])("rol %s → 401", async (role) => {
  m.auth.mockResolvedValue(role ? { user: { role } } : null);
  const res = await GET(url("table-1", "order-1"), params("table-1"));
  expect(res.status).toBe(401);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
});

it("sin orderId → 400; sin comercio activo → 403; mesa de otro comercio → 403", async () => {
  m.auth.mockResolvedValue({ user: { role: "operator" } });
  expect((await GET(url("table-1"), params("table-1"))).status).toBe(400);
  m.active.mockResolvedValueOnce(null);
  expect((await GET(url("table-1", "order-1"), params("table-1"))).status).toBe(403);
  m.tableFind.mockResolvedValueOnce({ id: "table-1", restaurantId: "other" });
  const res = await GET(url("table-1", "order-1"), params("table-1"));
  expect(res.status).toBe(403);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
});

it("si la cuenta pedida no es la última de la mesa → 404 sin leerla", async () => {
  m.auth.mockResolvedValue({ user: { role: "mesero" } });
  m.orderFindFirst.mockResolvedValueOnce({ id: "order-newer" });
  const res = await GET(url("table-1", "order-1"), params("table-1"));
  expect(res.status).toBe(404);
  expect(m.orderFindFirst).toHaveBeenCalledTimes(1);
});
