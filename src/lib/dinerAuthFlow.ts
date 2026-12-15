/** Indicador de un solo uso: volver a la carta tras auth e identificar en pedido. */

export type DinerAuthReturnMarker = {
  returnTo: string;
  autoIdentifyOrderId: string | null;
  createdAt: number;
};

const storageKey = (slug: string) => `mesapay:diner-auth-return:${slug}`;

const MAX_AGE_MS = 30 * 60 * 1000;

export function markDinerAuthReturn(
  slug: string,
  returnTo: string,
  autoIdentifyOrderId: string | null,
) {
  if (typeof sessionStorage === "undefined") return;
  const marker: DinerAuthReturnMarker = {
    returnTo,
    autoIdentifyOrderId,
    createdAt: Date.now(),
  };
  sessionStorage.setItem(storageKey(slug), JSON.stringify(marker));
}

export function peekDinerAuthReturn(slug: string): DinerAuthReturnMarker | null {
  if (typeof sessionStorage === "undefined") return null;
  try {
    const raw = sessionStorage.getItem(storageKey(slug));
    if (!raw) return null;
    const marker = JSON.parse(raw) as DinerAuthReturnMarker;
    if (Date.now() - marker.createdAt > MAX_AGE_MS) {
      sessionStorage.removeItem(storageKey(slug));
      return null;
    }
    return marker;
  } catch {
    return null;
  }
}

/** Lee y borra el marcador (un solo uso). */
export function takeDinerAuthReturn(slug: string): DinerAuthReturnMarker | null {
  const marker = peekDinerAuthReturn(slug);
  if (marker) sessionStorage.removeItem(storageKey(slug));
  return marker;
}

export function pathWithSignedInQuery(path: string): string {
  const url = new URL(path, "https://mesapay.local");
  url.searchParams.set("signedIn", "1");
  return `${url.pathname}${url.search}${url.hash}`;
}

export function withSignedInQuery(path: string): string {
  if (typeof window !== "undefined") {
    return pathWithSignedInQuery(path);
  }
  return pathWithSignedInQuery(path);
}

export function consumeSignedInQuery(): boolean {
  if (typeof window === "undefined") return false;
  const url = new URL(window.location.href);
  if (url.searchParams.get("signedIn") !== "1") return false;
  url.searchParams.delete("signedIn");
  const next = `${url.pathname}${url.search}${url.hash}`;
  window.history.replaceState(null, "", next);
  return true;
}

export function tryCloseAuxiliaryTab() {
  if (typeof window === "undefined") return;
  try {
    window.close();
  } catch {
    /* El navegador suele ignorar close() en pestañas abiertas desde el correo. */
  }
}