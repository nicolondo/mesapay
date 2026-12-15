/** Secciones abiertas recientemente desde ⌘K — persistencia por dispositivo. */

export const NAV_SEARCH_RECENT_MAX = 5;

export function navigationSearchRecentStorageKey(scope: string): string {
  const safe = scope.trim() || "anon";
  return `mesapay.navigationSearchRecent.${safe}`;
}

export function parseRecentHrefs(raw: string | null): string[] {
  try {
    const parsed: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === "string")
      : [];
  } catch {
    return [];
  }
}

/** Filtra ids que ya no están en el índice de destinos permitidos. */
export function filterRecentHrefs(hrefs: readonly string[], allowed: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const href of hrefs) {
    if (!allowed.has(href)) continue;
    if (out.includes(href)) continue;
    out.push(href);
    if (out.length >= NAV_SEARCH_RECENT_MAX) break;
  }
  return out;
}

/** Añade un destino al frente, deduplica y respeta el tope. */
export function pushRecentHref(hrefs: readonly string[], href: string): string[] {
  return [href, ...hrefs.filter((entry) => entry !== href)].slice(0, NAV_SEARCH_RECENT_MAX);
}