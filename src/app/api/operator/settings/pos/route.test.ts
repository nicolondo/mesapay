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
    // La entrega que la publique pone esto en true; mientras sea false,
    // encenderla es un PILOTO y sólo lo abre el admin de plataforma.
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

/**
 * EL PILOTO. Mientras la pantalla no se publique, encender la caja lo
 * decide el ROL REAL DE LA SESIÓN: sólo el admin de plataforma, para
 * poder pilotarla en un comercio de verdad sin abrírsela a todo el
 * mundo. Impersonar NO cambia el rol —cambia el comercio activo, que es
 * una cookie—, así que el admin de plataforma puede encenderla en el
 * comercio piloto y un `group_admin` sigue sin poder en ninguno.
 */
describe("el piloto: quién puede ENCENDER la caja sin pantalla publicada", () => {
  it("el admin de plataforma sí, en su propio contexto", async () => {
    m.role = "platform_admin";
    expect((await put({ enabled: true })).status).toBe(200);
    expect(m.update).toHaveBeenCalledWith({
      where: { id: "r1" },
      data: { posEnabled: true },
    });
  });

  it("y también IMPERSONANDO al comercio piloto: manda el rol, no la cookie", async () => {
    // Impersonar sólo cambia el comercio activo (`getActiveRestaurantId`).
    m.role = "platform_admin";
    m.restaurantId = "piloto";
    expect((await put({ enabled: true })).status).toBe(200);
    expect(m.update).toHaveBeenCalledWith({
      where: { id: "piloto" },
      data: { posEnabled: true },
    });
  });

  it("el DUEÑO del comercio todavía no: 409 y la columna intacta", async () => {
    m.role = "operator";
    const res = await put({ enabled: true });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "pos_screen_not_shipped" });
    expect(m.update).not.toHaveBeenCalled();
  });

  it("el admin de grupo tampoco, ni impersonando un local de su grupo", async () => {
    for (const restaurantId of ["r1", "local-del-grupo"]) {
      m.role = "group_admin";
      m.restaurantId = restaurantId;
      m.update.mockClear();
      expect((await put({ enabled: true })).status).toBe(409);
      expect(m.update).not.toHaveBeenCalled();
    }
  });

  it.each(["mesero", "terminal", "kitchen", "bar", null])(
    "%s sigue en 403: esto no es un permiso de configuración",
    async (role) => {
      m.role = role;
      expect((await put({ enabled: true })).status).toBe(403);
      expect(m.update).not.toHaveBeenCalled();
    },
  );

  it.each(["operator", "platform_admin", "group_admin"])(
    "%s SÍ puede apagarla: la palanca de emergencia no cambia",
    async (role) => {
      m.role = role;
      expect((await put({ enabled: false })).status).toBe(200);
      expect(m.update).toHaveBeenCalledWith({
        where: { id: "r1" },
        data: { posEnabled: false },
      });
      // Y se serializa con abrir tiquetes, como cualquier apagado.
      expect(m.lock).toHaveBeenCalledTimes(1);
    },
  );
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
