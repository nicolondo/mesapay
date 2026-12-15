import { describe, expect, it } from "vitest";
import { ADMIN_NAV_GROUPS, adminNavGroups, resolveAdminLocation, WHATSAPP_HREF } from "./adminNav";

describe("platform administration navigation", () => {
  it("keeps every platform destination reachable exactly once", () => {
    const hrefs = ADMIN_NAV_GROUPS.flatMap((group) => group.items.map((item) => item.href));
    expect(new Set(hrefs).size).toBe(hrefs.length);
    expect(hrefs.sort()).toEqual([
      "/admin/resumen", "/admin/restaurants", "/admin/groups", "/admin/plans",
      "/admin/audit", "/admin/comisiones", "/admin/wallet", "/comercial",
      "/admin/configuracion", "/admin/whatsapp",
    ].sort());
  });

  it("muestra WhatsApp sólo a quien tiene acceso al buzón", () => {
    const hrefs = (whatsapp: boolean) => adminNavGroups({ whatsapp }).flatMap((group) => group.items.map((item) => item.href));
    expect(hrefs(true)).toContain(WHATSAPP_HREF);
    expect(hrefs(false)).not.toContain(WHATSAPP_HREF);
    expect(hrefs(false)).toHaveLength(hrefs(true).length - 1);
    expect(adminNavGroups({ whatsapp: false }).map((group) => group.key)).toEqual(ADMIN_NAV_GROUPS.map((group) => group.key));
    // Para quien no lo ve, la ruta no se resuelve: la cabecera no delata el buzón.
    expect(resolveAdminLocation("/admin/whatsapp", adminNavGroups({ whatsapp: false }))).toBeNull();
    expect(resolveAdminLocation("/admin/whatsapp", adminNavGroups({ whatsapp: true }))?.item.href).toBe(WHATSAPP_HREF);
  });

  it.each([
    ["/admin/restaurants", "/admin/restaurants", null],
    ["/admin/restaurants/", "/admin/restaurants", null],
    ["/admin/restaurants/new", "/admin/restaurants", "newRestaurant"],
    ["/admin/restaurants/eliminados", "/admin/restaurants", "deletedRestaurants"],
    ["/admin/restaurants/local-1", "/admin/restaurants", "restaurantDetail"],
    ["/admin/restaurants/local-1/pagos", "/admin/restaurants", "restaurantPayments"],
    ["/admin/groups/group-1", "/admin/groups", "groupDetail"],
    ["/admin/resumen", "/admin/resumen", null],
    ["/admin/plans", "/admin/plans", null],
    ["/admin/wallet", "/admin/wallet", null],
    ["/admin/audit", "/admin/audit", null],
    ["/admin/configuracion", "/admin/configuracion", null],
    ["/admin/comisiones", "/admin/comisiones", null],
    ["/comercial/leads", "/comercial", null],
    ["/admin/cuenta", "/admin/cuenta", null],
    ["/admin/whatsapp", "/admin/whatsapp", null],
  ])("resolves %s without losing its parent section", (path, href, detailKey) => {
    const location = resolveAdminLocation(path);
    expect(location?.item.href).toBe(href);
    expect(location?.detailKey).toBe(detailKey);
  });

  it.each(["/admin/whatsapp-otro", "/admin/restaurants-extra", "/admin/groups-other", "/unknown", "/admin", ""])(
    "does not mark a similarly named or unknown route active: %s", (path) => {
      expect(resolveAdminLocation(path)).toBeNull();
    },
  );
});
