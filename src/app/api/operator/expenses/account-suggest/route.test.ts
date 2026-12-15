// POST /api/operator/expenses/account-suggest: acceso (sesión, módulo),
// validación del cuerpo y aislamiento por comercio del proveedor.
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  ctx: { restaurantId: "r1", country: "CO", userId: "u1" } as Record<string, unknown>,
  supplierFindFirst: vi.fn(),
  choose: vi.fn(),
  allow: vi.fn(),
}));
vi.mock("@/lib/secureApi", () => ({ secureApi: (h: unknown) => h }));
vi.mock("@/lib/erp/access", () => ({
  getErpContext: async () => m.ctx,
  isDenied: (c: Record<string, unknown>) => "error" in c,
}));
vi.mock("@/lib/db", () => ({ db: { supplier: { findFirst: m.supplierFindFirst } } }));
vi.mock("@/lib/erp/chartAi", () => ({ chooseExpenseAccountWithAi: m.choose }));
vi.mock("@/lib/erp/expenseAccountAiLimit", () => ({ allowExpenseAccountAi: m.allow }));

import { POST } from "./route";

const post = (body: unknown) =>
  (POST as unknown as (r: Request) => Promise<Response>)(
    new Request("http://x/api/operator/expenses/account-suggest", {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );

beforeEach(() => {
  vi.resetAllMocks();
  m.ctx = { restaurantId: "r1", country: "CO", userId: "u1" };
  m.supplierFindFirst.mockResolvedValue(null);
  m.allow.mockResolvedValue(true);
  m.choose.mockResolvedValue({
    ok: true,
    choice: { code: "513530", name: "Energía eléctrica", type: "gasto", reason: "Servicio de energía." },
  });
});

describe("POST /api/operator/expenses/account-suggest", () => {
  it("sin sesión → 401 y no llama a la IA", async () => {
    m.ctx = { error: "unauthorized", status: 401 };
    const res = await post({ description: "Luz" });
    expect(res.status).toBe(401);
    expect(m.choose).not.toHaveBeenCalled();
  });

  it("sin el módulo de contabilidad → 403 y no llama a la IA", async () => {
    m.ctx = { error: "module_disabled", status: 403 };
    const res = await post({ description: "Luz" });
    expect(res.status).toBe(403);
    expect(m.choose).not.toHaveBeenCalled();
  });

  it("entrada inválida → 400", async () => {
    for (const body of ["no-json", { description: "x".repeat(301) }, { documentType: "otro" }, { description: 5 }, { locale: "fr" }]) {
      const res = await post(body);
      expect(res.status).toBe(400);
    }
    const huge = await post(JSON.stringify({ description: "Luz", pad: "x".repeat(5000) }));
    expect(huge.status).toBe(400);
    expect(m.choose).not.toHaveBeenCalled();
  });

  it("devuelve la cuenta elegida con el comercio de la sesión", async () => {
    m.supplierFindFirst.mockResolvedValue({ name: "EPM" });
    const res = await post({
      description: "Recibo de luz",
      category: "Servicios",
      supplierId: "s1",
      documentType: "e_invoice",
      locale: "pt",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      choice: { code: "513530", name: "Energía eléctrica", type: "gasto", reason: "Servicio de energía." },
    });
    expect(m.supplierFindFirst).toHaveBeenCalledWith({
      where: { id: "s1", restaurantId: "r1" },
      select: { name: true },
    });
    expect(m.choose).toHaveBeenCalledWith({
      restaurantId: "r1",
      country: "CO",
      locale: "pt",
      input: { description: "Recibo de luz", category: "Servicios", supplierName: "EPM", documentType: "e_invoice" },
    });
  });

  it("el proveedor de OTRO comercio no aporta su nombre; un restaurantId en el cuerpo se ignora", async () => {
    // findFirst filtra por el comercio de la sesión: el de r2 no aparece.
    m.supplierFindFirst.mockResolvedValue(null);
    const res = await post({ description: "Arriendo", supplierId: "s-de-r2", restaurantId: "r2" });
    expect(res.status).toBe(200);
    expect(m.choose).toHaveBeenCalledWith(
      expect.objectContaining({ restaurantId: "r1", input: expect.objectContaining({ supplierName: null }) }),
    );
  });

  it("I2: con el cupo del comercio agotado → 429 rate_limited, sin llamar a la IA", async () => {
    m.allow.mockResolvedValue(false);
    const res = await post({ description: "Recibo de luz" });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(await res.json()).toEqual({ error: "rate_limited" });
    expect(m.allow).toHaveBeenCalledWith("r1");
    expect(m.choose).not.toHaveBeenCalled();
  });

  it("sin datos suficientes responde 422 sin gastar cupo", async () => {
    const res = await post({ description: " .. ", category: "" });
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "insufficient_data" });
    expect(m.allow).not.toHaveBeenCalled();
    expect(m.choose).not.toHaveBeenCalled();
  });

  it("traduce los errores de la IA a estados", async () => {
    const cases: Array<[string, number]> = [
      ["ai_unavailable", 502],
      ["insufficient_data", 422],
      ["no_match", 422],
      ["empty_chart", 422],
    ];
    for (const [error, status] of cases) {
      m.choose.mockResolvedValueOnce({ ok: false, error });
      const res = await post({ description: "Algo" });
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ error });
    }
  });
});
