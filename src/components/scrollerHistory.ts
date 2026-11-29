export type ScrollEntry = {
  id: string;
  href: string;
  top: number;
  listId?: string;
  listImmediatelyBefore?: boolean;
};

// Only the operator shell persists entries. Its key includes the user and tenant.
export function readScrollEntries(key?: string): Map<string, ScrollEntry> {
  if (key) {
    try {
      return new Map(JSON.parse(sessionStorage.getItem(key) ?? "[]"));
    } catch { /* Restricted storage still permits in-memory navigation. */ }
  }
  return new Map();
}

export function saveScrollEntries(key: string | undefined, entries: Map<string, ScrollEntry>) {
  if (key) {
    try {
      sessionStorage.setItem(key, JSON.stringify([...entries]));
    } catch { /* Storage can be unavailable in a private tab. */ }
  }
}

export function restoreScrollTop(panel: HTMLElement, top: number, settled?: () => void) {
  const apply = () => {
    const reachable = Math.min(top, Math.max(0, panel.scrollHeight - panel.clientHeight));
    if (panel.scrollTop !== reachable) panel.scrollTop = reachable;
    return panel.scrollTop;
  };
  let applied = apply();
  let height = panel.scrollHeight;
  let expired = false;
  if (Math.abs(applied - top) < 1 && !panel.querySelector("[data-scroll-loading]")) return;

  const listeners = new AbortController();
  const resize = new ResizeObserver(retry);
  const observeContent = () => {
    resize.disconnect();
    for (const child of panel.children) resize.observe(child);
  };
  const observer = new MutationObserver(() => {
    observeContent();
    retry();
  });
  // A finished but permanently shorter page can later receive unrelated SSE
  // updates. Only the actual route loading boundary may outlive this deadline.
  const deadline = setTimeout(() => {
    expired = true;
    if (!panel.querySelector("[data-scroll-loading]")) finish();
  }, 30_000);

  function stop() {
    clearTimeout(deadline);
    observer.disconnect();
    resize.disconnect();
    listeners.abort();
  }
  function finish() {
    stop();
    settled?.();
  }
  function retry() {
    if (listeners.signal.aborted) return;
    const loading = panel.querySelector("[data-scroll-loading]");
    if (!loading && panel.scrollHeight === height && panel.scrollTop !== applied) return finish();
    height = panel.scrollHeight;
    applied = apply();
    if (!loading && (Math.abs(applied - top) < 1 || expired)) finish();
  }
  const options = { passive: true, signal: listeners.signal };
  panel.addEventListener("scroll", retry, options);
  for (const type of ["wheel", "touchstart", "keydown", "pointerdown"]) {
    panel.addEventListener(type, finish, options);
  }
  observeContent();
  observer.observe(panel, { childList: true, subtree: true });
  return stop;
}
