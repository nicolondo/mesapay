import { parseSalesFilters, salesHref, DEFAULT_PERIOD, DEFAULT_TIME_AXIS, TIME_AXES, type SalesFilters } from "./filters";

const MAX_AGE = 30 * 86_400_000;

export function serializePeriod(filters: SalesFilters, now: number): string {
  // El período no se persiste: al volver sin query en la URL siempre queda el mes en curso.
  return JSON.stringify({ axis: filters.axis, categories: filters.dims.categoria, savedAt: now });
}

export function restoredPeriodHref(search: string, stored: string | null, now: number, categoryIds: readonly string[] = []): string | null {
  if (search || !stored) return null;
  try {
    const value = JSON.parse(stored);
    if (!value || !Number.isSafeInteger(value.savedAt) || value.savedAt > now ||
        now - value.savedAt > MAX_AGE || !TIME_AXES.includes(value.axis)) return null;
    const available = new Set(categoryIds);
    const categories = Array.isArray(value.categories)
      ? value.categories.filter((id: unknown): id is string => typeof id === "string" && available.has(id))
      : [];
    if (value.axis === DEFAULT_TIME_AXIS && categories.length === 0) return null;
    const filters = parseSalesFilters({
      categoria: categories.length ? categories : undefined,
      tiempo: value.axis !== DEFAULT_TIME_AXIS ? value.axis : undefined,
    });
    return salesHref({ ...filters, period: DEFAULT_PERIOD, desde: null, hasta: null, origen: null });
  } catch {
    return null;
  }
}
