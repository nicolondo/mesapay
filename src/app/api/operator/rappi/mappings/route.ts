import { db } from "@/lib/db";
import { secureApi } from "@/lib/secureApi";
import { normalizeModifiers } from "@/lib/modifiers";
import { input, operator, respond } from "@/lib/rappi/api";
import { mappingSchema, RappiError } from "@/lib/rappi/contract";

export const GET = secureApi(async () => respond(async () => {
  const restaurantId = await operator();
  const [mappings, menu] = await Promise.all([
    db.rappiMapping.findMany({ where: { restaurantId }, orderBy: { value: "asc" } }),
    db.menuItem.findMany({ where: { restaurantId }, select: { id: true, name: true, modifiers: true }, orderBy: { name: "asc" } }),
  ]);
  return { mappings, menu: menu.map(m => ({ ...m, modifiers: normalizeModifiers(m.modifiers) })) };
}));

export const PUT = secureApi(async (req: Request) => respond(async () => {
  const restaurantId = await operator();
  const parsed = mappingSchema.safeParse(await input(req));
  if (!parsed.success) throw new RappiError("invalid", 400);
  const { kind, value, by, menuItemId, modifierId, optionLabel } = parsed.data;
  const item = await db.menuItem.findFirst({ where: { id: menuItemId, restaurantId }, select: { modifiers: true } });
  if (!item) throw new RappiError("not_found", 404);
  if (kind === "topping" && !normalizeModifiers(item.modifiers)
    .some(m => m.id === modifierId && m.opts.some(o => o.label === optionLabel)))
    throw new RappiError("invalid_modifier", 400);
  const key = { restaurantId, kind, by, value, scope: kind === "product" ? "" : menuItemId };
  const target = { menuItemId, modifierId, optionLabel };
  return db.rappiMapping.upsert({
    where: { restaurantId_kind_scope_by_value: key }, create: { ...key, ...target }, update: target,
  });
}));

export const DELETE = secureApi(async (req: Request) => respond(async () => {
  const restaurantId = await operator();
  const id = new URL(req.url).searchParams.get("id");
  if (!id) throw new RappiError("invalid", 400);
  const result = await db.rappiMapping.deleteMany({ where: { id, restaurantId } });
  if (!result.count) throw new RappiError("not_found", 404);
  return { ok: true };
}));
