import "server-only";
import { db } from "@/lib/db";
import { override, preferredFor, selectModel, usages, type Model, type Selections, type Usage } from "./catalog";
import { credentials } from "./review";
import { InvalidPreference, resolveUses } from "./store";

export async function savePreference(usage: Usage, model: string | null) {
  const { groups } = await credentials();
  const group = [...groups.values()].find(g => g.uses.includes(usage));
  if (!group || override(usage)) throw new InvalidPreference();
  await resolveUses(group.client, group.uses, { save: { usage, model } });
}

/** Sólo lectura. Abrir Admin no llama al proveedor ni transmite llaves o huellas. */
export async function dashboard() {
  const { groups, menuFailed } = await credentials();
  const [catalogs, settings, events] = await Promise.all([
    db.aiModelCatalog.findMany({ where: { scope: { in: [...groups.keys()] } } }),
    db.aiModelPreference.findMany(),
    db.aiModelEvent.findMany({
      orderBy: { createdAt: "desc" }, take: 20,
      select: { id: true, usage: true, preferred: true, effective: true, kind: true, detail: true, createdAt: true, sentAt: true },
    }),
  ]);
  const incompatible = await db.aiModelEvent.findMany({
    where: { kind: "incompatible", scope: { in: [...groups.keys()] } },
    select: { scope: true, usage: true, effective: true, createdAt: true },
  });
  const rows = usages.map(usage => {
    const scope = [...groups].find(([, g]) => g.uses.includes(usage))?.[0];
    const catalog = catalogs.find(c => c.scope === scope);
    const saved = settings.find(s => s.usage === usage)?.model ?? null;
    const preferred = preferredFor(usage, saved);
    const last = (catalog?.selections as Selections | undefined)?.[usage];
    const { available, effective, newer, confirmed } = selectModel(usage, preferred, (catalog?.models ?? []) as Model[], last);
    const selected = effective?.id ?? null;
    const changedAt = last?.preferred === preferred && last.effective === selected ? last.changedAt : null;
    return {
      usage, saved, preferred, effective: selected, newer, fixed: !!override(usage),
      available: available.map(m => m.id), changedAt, checkedAt: catalog?.checkedAt?.toISOString() ?? null,
      status: !scope ? "unconfigured" : !catalog?.checkedAt || !confirmed ? "unchecked" : !selected ? "missing" :
        selected === preferred ? "active" :
        // El reemplazo vigente rechazó con 400 una petición de este uso antes
        // de responder ninguna bien. Su primera respuesta correcta (verified)
        // o una selección nueva (changedAt posterior) retiran el estado.
        !last?.verified && last?.effective === selected && incompatible.some(e =>
          e.scope === scope && e.usage === usage && e.effective === selected &&
          e.createdAt.getTime() >= Date.parse(last.changedAt)) ? "incompatible" :
        "replaced",
    } as const;
  });
  return {
    rows, menuFailed,
    events: events.map(e => ({ ...e, usage: e.usage as Usage | "catalog", createdAt: e.createdAt.toISOString(), sentAt: e.sentAt?.toISOString() ?? null })),
  };
}

export type Dashboard = Awaited<ReturnType<typeof dashboard>>;
