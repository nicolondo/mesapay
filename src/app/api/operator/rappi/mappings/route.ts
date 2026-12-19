import { loadMappings } from "@/lib/rappi/kitchen";
import type { Item } from "@/lib/rappi/payload";
import { db } from "@/lib/db";
import { secureApi } from "@/lib/secureApi";
import { normalizeModifiers } from "@/lib/modifiers";
import { input, operator, respond } from "@/lib/rappi/api";
import { mappingSchema, RappiError } from "@/lib/rappi/contract";

export const GET = secureApi(async (req: Request) => respond(async () => {
  const params=new URL(req.url).searchParams;
  const order=params.get("order");
  const path=params.get("line");
  const restaurantId = await operator();
  const [mappings, menu, recent, map] = await Promise.all([
    db.rappiMapping.findMany({ where: { restaurantId }, orderBy: { value: "asc" } }),
    db.menuItem.findMany({ where: { restaurantId }, select: { id: true, name: true, modifiers: true }, orderBy: { name: "asc" } }),
    db.rappiOrder.findMany({ where: { store: { restaurantId } }, select: { id:true, items: true }, orderBy: { createdAt: "desc" }, take: 200 }),
    loadMappings(db, restaurantId),
  ]);
  // Recalcular contra la carta de hoy sin modificar las instantáneas de cocina.
  const pending = new Map();
  // El enlace lleva sólo el identificador interno y los índices, nunca el
  // nombre, el SKU ni comentarios. Incluir también pedidos fuera de la ventana.
  if (order && order.length<60 && !recent.some(row=>row.id===order)) {
    const source=await db.rappiOrder.findFirst({
      where:{id:order,store:{restaurantId,enabled:true}},select:{id:true,items:true},
    });
    if(source) recent.push(source);
  }
  let selected: string | null=null;
  let requiresParent=false;
  function collect(item: Item, line: string | null, parent?: Item, rootKey?:string) {
    const { id, sku, name } = item;
    const kind = parent ? "topping" : "product";
    const key = JSON.stringify([kind, parent?.menuItemId ?? parent?.name, id || sku || name]);
    if (!item.mapped) pending.set(key, { key, kind, id, sku, name, parent: parent?.name, menuItemId: parent?.menuItemId });
    if (line && line===path && !item.mapped) {
      requiresParent=!!parent && !parent.menuItemId;
      selected=requiresParent ? rootKey! : key;
    }
    item.subitems.forEach((child,i)=>collect(child,line && line+"."+i,parent ?? item,rootKey ?? key));
  }
  for (const row of recent) ((row.items ?? []) as Item[]).forEach((line,i)=>collect(map(line).snapshot,row.id===order?String(i):null));
  return { selected, requiresParent, pending: Array.from(pending.values()), mappings, menu: menu.map(m => ({ ...m, modifiers: normalizeModifiers(m.modifiers) })) };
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
