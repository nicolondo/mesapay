// Plan de cuentas — rótulos y filtro del árbol, compartidos por la pestaña
// y su exportación (así el archivo filtra y rotula igual que la pantalla).

/** Clave de `opErp` del tipo de cuenta. */
export const CHART_TYPE_KEY: Record<string, string> = {
  activo: "ctypeActivo",
  pasivo: "ctypePasivo",
  patrimonio: "ctypePatrimonio",
  ingreso: "ctypeIngreso",
  gasto: "ctypeGasto",
  costo: "ctypeCosto",
};

export function chartTypeKey(type: string): string {
  return CHART_TYPE_KEY[type] ?? "ctypeOther";
}

type TreeAccount = { code: string; name: string; parentCode: string | null };

/**
 * Cuentas cuyo código o nombre contiene `q` (sin distinguir mayúsculas) MÁS
 * sus madres, para que el árbol siga leyéndose. Sin `q`, todas. Un ciclo en
 * los datos no cuelga el recorrido.
 */
export function filterChartTree<T extends TreeAccount>(accounts: readonly T[], q: string): T[] {
  const term = q.trim().toLowerCase();
  if (!term) return [...accounts];
  const byCode = new Map(accounts.map((a) => [a.code, a]));
  const keep = new Set<string>();
  for (const a of accounts) {
    if (!a.code.includes(term) && !a.name.toLowerCase().includes(term)) continue;
    keep.add(a.code);
    let p = a.parentCode;
    while (p && !keep.has(p)) {
      keep.add(p);
      p = byCode.get(p)?.parentCode ?? null;
    }
  }
  return accounts.filter((a) => keep.has(a.code));
}
