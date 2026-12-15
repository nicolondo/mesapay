"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import type { NavEntry } from "./OperatorMobileMenu";
import { AppDialog } from "@/components/ui/AppDialog";
import { Icon, routeIcon } from "@/components/ui/Icon";
import {
  destinationsForNav,
  filterSearchLinks,
  type SearchLink,
} from "@/lib/operatorSearch";
import {
  filterRecentHrefs,
  navigationSearchRecentStorageKey,
  parseRecentHrefs,
  pushRecentHref,
} from "@/lib/navigationSearchRecent";

export function NavigationSearch({
  items,
  recentScope = "anon",
}: {
  items: NavEntry[];
  recentScope?: string;
}) {
  const t = useTranslations("workspaceUi");
  const tAll = useTranslations();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [recentHrefs, setRecentHrefs] = useState<string[]>([]);
  const storageKey = navigationSearchRecentStorageKey(recentScope);

  const allLinks: SearchLink[] = useMemo(() => {
    const navLinks: SearchLink[] = items.flatMap((i) =>
      "children" in i
        ? i.children.map((c) => ({ ...c, group: i.label }))
        : [{ ...i, group: t("workspace") }],
    );
    const subLinks: SearchLink[] = destinationsForNav(navLinks.map((l) => l.href)).map((dest) => ({
      href: dest.href,
      label: tAll(dest.labelKey),
      group: tAll(dest.groupKey),
      keywords: dest.keywordsKey ? tAll(dest.keywordsKey) : undefined,
      sub: true,
    }));
    return [...navLinks, ...subLinks];
  }, [items, t, tAll]);

  const allowedSet = useMemo(() => new Set(allLinks.map((l) => l.href)), [allLinks]);

  const openDialog = useCallback(() => {
    setRecentHrefs(
      filterRecentHrefs(parseRecentHrefs(localStorage.getItem(storageKey)), allowedSet),
    );
    setQuery("");
    setOpen(true);
  }, [storageKey, allowedSet]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        e.key.toLowerCase() === "k" &&
        !document.querySelector("dialog[open]")
      ) {
        e.preventDefault();
        openDialog();
      }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [openDialog]);

  const matches = filterSearchLinks(allLinks, query);
  const trimmed = query.trim();
  const recentLinks =
    !trimmed
      ? recentHrefs
          .map((href) => allLinks.find((link) => link.href === href))
          .filter((link): link is SearchLink => link !== undefined)
      : [];
  const recentHrefSet = new Set(recentLinks.map((link) => link.href));
  const restMatches = trimmed ? matches : matches.filter((link) => !recentHrefSet.has(link.href));

  function remember(href: string) {
    if (!allowedSet.has(href)) return;
    const next = filterRecentHrefs(pushRecentHref(recentHrefs, href), allowedSet);
    setRecentHrefs(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      // Sin storage (modo privado): sólo se pierde el historial local.
    }
  }

  function renderResult(link: SearchLink) {
    return (
      <Link
        key={link.href}
        href={link.href}
        prefetch={false}
        onClick={() => {
          remember(link.href);
          setOpen(false);
        }}
        className="mp-command-result"
      >
        <Icon name={routeIcon(link.href)} />
        <span className="flex-1">
          {link.label}
          <span className="block text-xs text-op-muted">{link.group}</span>
        </span>
        <Icon name="arrow" />
      </Link>
    );
  }

  return (
    <>
      <button
        type="button"
        className="mp-workspace-search"
        aria-label={t("findSection")}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          openDialog();
        }}
        aria-keyshortcuts="Control+k Meta+k"
      >
        <Icon name="search" />
        <span>{t("findSection")}</span>
        <kbd aria-hidden="true">⌘ K</kbd>
      </button>
      {open && (
        <AppDialog
          label={t("findSection")}
          onClose={() => setOpen(false)}
          className="mp-command"
        >
          <div className="sticky top-0 z-10 flex items-center gap-3 border-b border-op-border bg-op-surface p-4">
            <Icon name="search" className="shrink-0 text-op-muted" />
            <div className="mp-command-search min-w-0 flex-1">
              <input
                autoFocus
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    setOpen(false);
                  }
                }}
                placeholder={t("findSection")}
                aria-label={t("findSection")}
                className="mp-command-search__input"
              />
            </div>
            <button
              className="mp-icon-button"
              onClick={() => setOpen(false)}
              aria-label={t("close")}
            >
              <Icon name="close" />
            </button>
          </div>
          <div className="max-h-[55dvh] overflow-y-auto p-2">
            {matches.length === 0 && (
              <p className="p-6 text-sm text-op-muted" role="status">
                {t("noSections")}
              </p>
            )}
            {trimmed ? (
              matches.map((link) => renderResult(link))
            ) : (
              <>
                {recentLinks.length > 0 && (
                  <div role="group" aria-labelledby="nav-search-recent-heading">
                    <p
                      id="nav-search-recent-heading"
                      className="px-3 pb-1 pt-2 font-mono text-[10px] uppercase tracking-[0.12em] text-op-muted"
                    >
                      {t("searchRecentSections")}
                    </p>
                    {recentLinks.map((link) => renderResult(link))}
                  </div>
                )}
                {restMatches.length > 0
                  && (recentLinks.length > 0 ? (
                    <div
                      role="group"
                      aria-labelledby="nav-search-all-heading"
                      className="mt-2 border-t border-op-border pt-2"
                    >
                      <p
                        id="nav-search-all-heading"
                        className="px-3 pb-1 pt-1 font-mono text-[10px] uppercase tracking-[0.12em] text-op-muted"
                      >
                        {t("searchAllSections")}
                      </p>
                      {restMatches.map((link) => renderResult(link))}
                    </div>
                  ) : (
                    restMatches.map((link) => renderResult(link))
                  ))}
              </>
            )}
          </div>
        </AppDialog>
      )}
    </>
  );
}