// El interruptor del POS de mostrador: quién puede tocarlo, qué guarda y
// —mientras la pantalla de caja no exista— que NO se pueda encender.
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  lock: vi.fn(async () => undefined),
  role: "operator" as string | null,
  restaurantId: "r1" as string | null,
  update: vi.fn(),
  audit: vi.fn(),
}));
vi.mock("@/lib/secureApi", () => ({ secureApi: (h: unknown) => h }));
vi.mock("@/auth", () => ({
  auth: async () => (m.role ? { user: { id: "u1", role: m.role } } : null),
}));
vi.mock("@/lib/activeRestaurant", () => ({
  getActiveRestaurantId: async () => m.restaurantId,
}));
vi.mock("@/lib/auditLog", () => ({ recordAuditEvent: m.audit }));
// El interruptor se escribe DENTRO de una transacción que toma el lock
// del pool de tiquetes: así una apertura que estaba esperando ese lock no
// puede crear su fila `pos` después del apagado (la fila ya no se borra).
vi.mock("@/lib/pos/posTicket", () => ({ lockPosTickets: m.lock }));
vi.mock("@/lib/db", () => ({
  db: {
    restaurant: { update: m.update },
    $transaction: async (fn: (tx: unknown) => unknown) =>
      fn({ restaurant: { update: m.update } }),
  },
}));

import { PUT } from "./route";
import { POS_SCREEN_SHIPPED } from "@/lib/pos/posSettings";

const put = (body: unknown) =>
  (PUT as unknown as (r: Request) => Promise<Response>)(
    new Request("http://x/api/operator/settings/pos", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  );

beforeEach(() => {
  m.role = "operator";
  m.restaurantId = "r1";
  m.update.mockReset().mockResolvedValue({});
  m.lock.mockClear();
  m.audit.mockReset().mockResolvedValue(undefined);
});

describe("quién puede tocar el interruptor", () => {
  it.each(["operator", "platform_admin", "group_admin"])("%s sí", async (role) => {
    m.role = role;
    expect((await put({ tipSuggested: true })).status).toBe(200);
  });
  it.each(["mesero", "terminal", "kitchen", "bar", null])("%s no", async (role) => {
    m.role = role;
    expect((await put({ tipSuggested: true })).status).toBe(403);
    expect(m.update).not.toHaveBeenCalled();
  });
  it("sin comercio activo no guarda nada", async () => {
    m.restaurantId = null;
    expect((await put({ tipSuggested: true })).status).toBe(400);
    expect(m.update).not.toHaveBeenCalled();
  });
});

describe("cambiar el interruptor se serializa con abrir tiquetes", () => {
  it("apagar toma el lock del pool antes de escribir", async () => {
    expect((await put({ enabled: false })).status).toBe(200);
    expect(m.lock).toHaveBeenCalledTimes(1);
    expect(m.update).toHaveBeenCalled();
  });

  it("tocar sólo la propina no necesita el lock", async () => {
    expect((await put({ tipSuggested: true })).status).toBe(200);
    expect(m.lock).not.toHaveBeenCalled();
  });
});

describe("activación bloqueada hasta que exista la pantalla de caja", () => {
  it("la pantalla todavía no salió", () => {
    // La entrega que trae el POS pone esto en true y descarta el bloqueo.
    expect(POS_SCREEN_SHIPPED).toBe(false);
  });

  it("encenderlo responde 409 con un CÓDIGO, no con copy en español", async () => {
    const res = await put({ enabled: true });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "pos_screen_not_shipped" });
    expect(m.update).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });

  it("encenderlo junto con otros ajustes tampoco cuela ninguno", async () => {
    const res = await put({ enabled: true, tipSuggested: true, printTicket: true });
    expect(res.status).toBe(409);
    expect(m.update).not.toHaveBeenCalled();
  });

  it("APAGARLO sí se permite siempre: es la palanca de emergencia", async () => {
    expect((await put({ enabled: false })).status).toBe(200);
    expect(m.update).toHaveBeenCalledWith({
      where: { id: "r1" },
      data: { posEnabled: false },
    });
  });
});

describe("qué guarda", () => {
  it("la propina sugerida", async () => {
    expect((await put({ tipSuggested: true })).status).toBe(200);
    expect(m.update).toHaveBeenCalledWith({
      where: { id: "r1" },
      data: { posTipSuggested: true },
    });
  });

  it("el tiquete impreso, incluido «Automático» (null)", async () => {
    await put({ printTicket: null });
    expect(m.update).toHaveBeenCalledWith({
      where: { id: "r1" },
      data: { posPrintTicket: null },
    });
    m.update.mockClear();
    await put({ printTicket: true });
    expect(m.update).toHaveBeenCalledWith({
      where: { id: "r1" },
      data: { posPrintTicket: true },
    });
  });

  it("un cuerpo vacío no escribe", async () => {
    expect((await put({})).status).toBe(400);
    expect(m.update).not.toHaveBeenCalled();
  });

  it("un cuerpo con basura se rechaza", async () => {
    expect((await put({ enabled: "sí" })).status).toBe(400);
    expect(m.update).not.toHaveBeenCalled();
  });

  it("deja rastro en la auditoría", async () => {
    await put({ tipSuggested: true });
    expect(m.audit).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "restaurant.pos.update", restaurantId: "r1" }),
    );
  });
});
