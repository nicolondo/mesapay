// UNA SOLA POLÍTICA. La pantalla y las rutas que escriben tiquetes
// tienen que admitir exactamente a la misma gente: antes el layout de
// /operator le daba 404 al mesero y la API le abría tiquetes igual.
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  restaurantId: "r1" as string | null,
  role: "operator" as string | null,
  chargeBlocked: false,
  posEnabled: true,
}));
vi.mock("@/lib/activeRestaurant", () => ({
  getActiveRestaurantId: async () => m.restaurantId,
  getActiveContext: async () =>
    m.role ? { restaurantId: m.restaurantId, session: { user: { id: "u1", role: m.role } } } : null,
}));
vi.mock("@/lib/chargeGuard", () => ({ isChargeBlocked: async () => m.chargeBlocked }));
vi.mock("@/lib/db", () => ({
  db: { restaurant: { findUnique: async () => ({ posEnabled: m.posEnabled }) } },
}));

import { OPERATOR_ROLES } from "@/lib/staffAccess";
import { posAccess, posDenied, posRoleAllowed, POS_ROLES } from "./posPolicy";

beforeEach(() => {
  m.restaurantId = "r1";
  m.role = "operator";
  m.chargeBlocked = false;
  m.posEnabled = true;
});

describe("quién puede usar la caja", () => {
  it("los mismos roles que deja pasar el layout de /operator", () => {
    expect([...POS_ROLES].sort()).toEqual([...OPERATOR_ROLES].sort());
  });

  it.each(["operator", "platform_admin", "group_admin"])("%s entra", async (role) => {
    m.role = role;
    expect(posRoleAllowed(role)).toBe(true);
    const access = await posAccess();
    expect(posDenied(access)).toBe(false);
  });

  it.each(["mesero", "terminal", "kitchen", "bar"])(
    "%s no: la pantalla tampoco lo deja entrar",
    async (role) => {
      m.role = role;
      expect(posRoleAllowed(role)).toBe(false);
      expect(await posAccess()).toEqual({ error: "forbidden", status: 403 });
    },
  );

  it("sin sesión del comercio, no", async () => {
    m.role = null;
    expect(await posAccess()).toEqual({ error: "forbidden", status: 403 });
  });

  it("sin comercio activo, no", async () => {
    m.restaurantId = null;
    expect(await posAccess()).toEqual({ error: "no_restaurant", status: 400 });
  });
});

describe("los otros dos frenos", () => {
  it("«solo el administrador inicia el cobro» también vale acá", async () => {
    m.chargeBlocked = true;
    expect(await posAccess()).toEqual({ error: "charge_admin_only", status: 403 });
  });

  it("con la caja apagada, la función no existe", async () => {
    m.posEnabled = false;
    expect(await posAccess()).toEqual({ error: "pos_disabled", status: 404 });
  });
});

describe("desde la ruta compartida de pedidos", () => {
  it("el comercio del slug tiene que ser el comercio activo", async () => {
    expect(await posAccess("otro")).toEqual({ error: "forbidden", status: 403 });
  });

  it("coincidiendo, pasa", async () => {
    expect(await posAccess("r1")).toMatchObject({ restaurantId: "r1", role: "operator" });
  });
});
