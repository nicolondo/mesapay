"use client";

import { useLayoutEffect, useRef } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { readScrollEntries, restoreScrollTop, saveScrollEntries, type ScrollEntry } from "./scrollerHistory";

function newScrollId() {
  return Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
}

export function ScrollerNavigationReset({ scrollerId, storageKey, listPath }: {
  scrollerId: string;
  storageKey?: string;
  listPath?: string;
}) {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const router = useRouter();
  const entries = useRef<Map<string, ScrollEntry> | null>(null);
  const current = useRef<ScrollEntry | null>(null);
  const popped = useRef<string | null>(null);
  const clicked = useRef<{ href: string; top: number } | null>(null);

  useLayoutEffect(() => {
    const onPop = () => {
      popped.current = location.href;
      clicked.current = null;
    };
    window.addEventListener("popstate", onPop, true);
    return () => window.removeEventListener("popstate", onPop, true);
  }, []);

  useLayoutEffect(() => {
    const panel = document.getElementById(scrollerId);
    if (!panel) return;
    const registry = entries.current ??= readScrollEntries(storageKey);
    const href = location.pathname + location.search;
    const previous = current.current;
    const samePath = previous?.href.split("?")[0] === pathname;
    const restoring = popped.current === location.href;
    const token = history.state?.mpScrollId;
    const saved = registry.get(token);
    const exact = saved?.href === href && (restoring || !previous || previous === saved) ? saved : undefined;
    const fallback = restoring && !token
      ? Array.from(registry.values()).reverse().find(candidate => candidate.href === href)
      : undefined;
    // A loading boundary can shrink the outgoing panel before the URL commits.
    if (previous && clicked.current?.href === location.href) previous.top = clicked.current.top;
    const origin = !restoring && previous && listPath && pathname.startsWith(listPath + "/")
      && previous.href.split("?")[0] === listPath;
    const entry: ScrollEntry = exact ?? {
      id: newScrollId(),
      href,
      hash: location.hash,
      top: fallback?.top ?? (samePath ? panel.scrollTop : 0),
      listId: origin ? previous.id : samePath ? previous?.listId : undefined,
      listImmediatelyBefore: !!origin && clicked.current?.href === location.href,
    };
    registry.delete(entry.id);
    registry.set(entry.id, entry);
    if (registry.size > 30) registry.delete(registry.keys().next().value!);
    current.current = entry;
    clicked.current = null;
    popped.current = null;

    const markEntry = () => {
      if (location.pathname + location.search === href && history.state?.mpScrollId !== entry.id) {
        history.replaceState({ ...history.state, mpScrollId: entry.id }, "");
      }
    };
    markEntry();
    const persist = () => saveScrollEntries(storageKey, registry);
    persist();
    let pending = false;
    const onScroll = () => {
      if (!pending && !popped.current && location.pathname + location.search === href) entry.top = panel.scrollTop;
    };
    const stop = exact || restoring || (previous && !samePath)
      ? restoreScrollTop(panel, entry.top, () => {
          pending = false;
          onScroll();
        }, !!location.hash && (restoring || !!exact))
      : undefined;
    pending = !!stop;

    const onClick = (event: MouseEvent) => {
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
      if (!link || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey
        || event.defaultPrevented || link.hasAttribute("download") || (link.target && link.target !== "_self")
        || link.origin !== location.origin) return;
      clicked.current = null;
      popped.current = null;
      onScroll();
      markEntry();
      persist();
      if (link.href === location.href) return;
      clicked.current = { href: link.href, top: entry.top };
      const list = entry.listId && registry.get(entry.listId);
      // Both the drawer and detail link can return to the originating list.
      // A query pushed inside the detail adds a history step in between.
      if (list && list.href.split("?")[0] === listPath && link.pathname === listPath && !link.search && !link.hash) {
        event.preventDefault();
        if (entry.listImmediatelyBefore && location.pathname + location.search === href) router.back();
        else {
          // The preceding entry may now be another detail. Replace this step
          // with a fresh document carrying the original list's scroll position.
          // Give the copy its own token for subsequent Back/Forward traversals.
          const id = newScrollId();
          registry.set(id, { ...list, id });
          persist();
          history.replaceState({ ...history.state, mpScrollId: id }, "", list.href + (list.hash ?? ""));
          location.reload();
        }
      }
    };
    const onHide = () => {
      if (location.pathname + location.search === href) {
        onScroll();
        markEntry();
      }
      persist();
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") onHide();
    };
    document.addEventListener("visibilitychange", onVisibility);
    panel.addEventListener("scroll", onScroll);
    document.addEventListener("click", onClick, true);
    window.addEventListener("pagehide", onHide);
    return () => {
      stop?.();
      persist();
      document.removeEventListener("visibilitychange", onVisibility);
      panel.removeEventListener("scroll", onScroll);
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("pagehide", onHide);
    };
  }, [pathname, search, scrollerId, listPath, storageKey, router]);

  return null;
}
