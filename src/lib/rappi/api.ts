import { getActiveContext } from "@/lib/activeRestaurant";
import { db } from "@/lib/db";
import { isModuleEnabled } from "@/lib/modules";
import { OPERATOR_ROLES } from "@/lib/staffAccess";
import { RappiError } from "./contract";
import { readBounded } from "./payload";

export async function hasRappi(tenant?: { id: string; suspended: boolean; enabledModules: unknown } | null) {
  if (!tenant || tenant.suspended || !isModuleEnabled(tenant.enabledModules, "rappi")) return false;
  return !!await db.rappiStore.findFirst({ where: { restaurantId: tenant.id, enabled: true }, select: { id: true } });
}

export async function operator(kds = false) {
  const ctx = await getActiveContext();
  const role = ctx?.session.user.role;
  if (!ctx?.restaurantId || !role || !(OPERATOR_ROLES.includes(role) || (kds && ["kitchen", "bar"].includes(role))))
    throw new RappiError("forbidden", 403);
  const tenant = await db.restaurant.findUnique({ where: { id: ctx.restaurantId },
    select: { enabledModules: true, suspended: true, rappiStores: { where: { enabled: true }, take: 1, select: { id: true } } },
  });
  if (tenant?.suspended || !tenant?.rappiStores.length || !isModuleEnabled(tenant.enabledModules, "rappi"))
    throw new RappiError("not_found", 404);
  return ctx.restaurantId;
}

export async function input(req: Request) {
  const raw = await readBounded(req, 32768);
  try { return JSON.parse(raw.toString("utf8")) as unknown; }
  catch { throw new RappiError("invalid", 400); }
}

export async function respond(handler: () => Promise<unknown>) {
  try {
    return Response.json(await handler(), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    if (e instanceof RappiError) return Response.json({ error: e.code }, { status: e.status });
    throw e;
  }
}
