// Comparación por valor de la configuración de venta proactiva. Pura (sin base
// de datos): la usan el servidor (updateFollowUpSettings) y el formulario de
// Ajustes. Nunca comparar con JSON.stringify sobre el JSONB guardado:
// PostgreSQL reordena las claves ({end, start}) y la comparación fallaría siempre.

export type SalesRange = { start: string; end: string };
export type SalesWindowsValue = { days: number[]; ranges: SalesRange[] };
export type SalesConfigValue = {
  enabled: boolean; opening: boolean; halfOpen: boolean; days: number[]; close: boolean; closeDay: number;
  windows: SalesWindowsValue; dailyCap: number; spacingMin: number; spacingMax: number;
};

/** Campos que cambian a quién y cuándo se escribe: cambiarlos invalida lo pendiente. */
export const SALES_SCHEDULE_FIELDS = ["enabled", "opening", "halfOpen", "days", "close", "closeDay", "windows"] as const;
const FIELDS = [...SALES_SCHEDULE_FIELDS, "dailyCap", "spacingMin", "spacingMax"] as const;
export type SalesConfigField = typeof FIELDS[number];

/** Forma canónica de las franjas: días sin repetir en orden y tramos por hora. */
export function canonicalWindows(w: SalesWindowsValue): SalesWindowsValue {
  return {
    days: [...new Set(w.days)].sort((a, b) => a - b),
    ranges: w.ranges.map(r => ({ start: r.start, end: r.end }))
      .sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end)),
  };
}

const sameList = (a: number[], b: number[]) => a.length === b.length && a.every((x, i) => x === b[i]);
function sameWindows(a: SalesWindowsValue, b: SalesWindowsValue) {
  const x = canonicalWindows(a), y = canonicalWindows(b);
  return sameList(x.days, y.days) && x.ranges.length === y.ranges.length &&
    x.ranges.every((r, i) => r.start === y.ranges[i].start && r.end === y.ranges[i].end);
}

/** Campos que difieren, comparados por valor. */
export function salesChanges(a: SalesConfigValue, b: SalesConfigValue): SalesConfigField[] {
  return FIELDS.filter(field => {
    if (field === "windows") return !sameWindows(a.windows, b.windows);
    if (field === "days") return !sameList(a.days, b.days);
    return a[field] !== b[field];
  });
}

/** El cambio reinicia el calendario (cancela lo pendiente de venta sin enviar). */
export const reschedules = (changes: SalesConfigField[]) =>
  changes.some(field => (SALES_SCHEDULE_FIELDS as readonly string[]).includes(field));
