"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import {
  buildDimensionFilterRows,
  countFilterResults,
  type DimensionChoice,
} from "@/lib/salesAnalysis/dimensionFilterRows";

function isHierarchical(choices: DimensionChoice[]): boolean {
  return choices.some((c) => c.parentId !== null);
}

export function SearchableDimensionFilter({
  mode,
  choices,
  selected,
  onApply,
  labelKey,
  allLabelKey,
  countLabelKey,
  clearLabelKey,
}: {
  mode: "category" | "product";
  choices: DimensionChoice[];
  selected: string[];
  onApply: (ids: string[]) => void;
  labelKey: "dim.categoria" | "dim.producto";
  allLabelKey: "allCategories" | "allProducts";
  countLabelKey: "categoryCount" | "productCount";
  clearLabelKey: "clearCategories" | "clearProducts";
}) {
  const t = useTranslations("salesAnalysis");
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(selected);
  const [query, setQuery] = useState("");
  const field = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const uid = useId().replace(/:/g, "");
  const labelId = `sales-${mode}-label-${uid}`;
  const summaryId = `sales-${mode}-summary-${uid}`;
  const optionsId = `sales-${mode}-options-${uid}`;
  const searchId = `sales-${mode}-search-${uid}`;
  const hierarchical = mode === "category" && isHierarchical(choices);

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !field.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }

  function toggle(choice: DimensionChoice) {
    setDraft((ids) => {
      if (ids.includes(choice.value)) return ids.filter((id) => id !== choice.value);
      if (hierarchical) {
        const children = new Set(choices.filter((c) => c.parentId === choice.value).map((c) => c.value));
        return [...ids.filter((id) => !children.has(id)), choice.value];
      }
      return [...ids, choice.value];
    });
  }

  const summary =
    selected.length > 1
      ? t(countLabelKey, { count: selected.length })
      : (choices.find((c) => c.value === selected[0])?.label ?? t(allLabelKey));

  const rows = useMemo(
    () =>
      buildDimensionFilterRows({
        choices,
        draft,
        query,
        hierarchical,
        allLabel: t(allLabelKey),
      }),
    [choices, draft, hierarchical, query, t, allLabelKey],
  );

  const optionRows = rows.filter((r): r is Extract<typeof rows[number], { kind: "all" | "option" }> => r.kind === "all" || r.kind === "option");
  const hiddenCount = rows.filter((r) => r.kind === "selected-hidden").length;
  const resultsCount = countFilterResults(rows);

  function onListKeyDown(e: React.KeyboardEvent) {
    if (!open) return;
    if (e.key === "Escape") {
      e.preventDefault();
      close();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== " ") return;
    const focusable = listRef.current?.querySelectorAll<HTMLElement>("[data-filter-row]");
    if (!focusable?.length) return;
    const idx = Array.from(focusable).findIndex((el) => el === document.activeElement);
    if (e.key === " ") {
      if (idx < 0) return;
      e.preventDefault();
      const row = optionRows[idx];
      if (!row || row.kind === "all") {
        if (row?.kind === "all") setDraft([]);
        return;
      }
      if (row.contextOnly || row.inherited) return;
      toggle(row.choice);
      return;
    }
    e.preventDefault();
    const next = e.key === "ArrowDown" ? (idx + 1) % focusable.length : (idx <= 0 ? focusable.length : idx) - 1;
    focusable[next]?.focus();
  }

  return (
    <div
      className="mp-sales-field relative"
      ref={field}
      onBlur={(e) => {
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(e) => {
        if (open && e.key === "Escape") {
          e.preventDefault();
          close();
        }
      }}
    >
      <span id={labelId}>{t(labelKey)}</span>
      <button
        type="button"
        ref={trigger}
        aria-expanded={open}
        aria-controls={optionsId}
        aria-labelledby={`${labelId} ${summaryId}`}
        className="flex h-10 min-h-[2.5rem] w-full items-center justify-between gap-2 rounded-xl border border-op-border bg-op-surface px-3 text-sm text-op-text"
        onClick={() => {
          if (!open) {
            setDraft(selected);
            setQuery("");
            setOpen(true);
            queueMicrotask(() => searchRef.current?.focus());
            return;
          }
          setOpen(false);
        }}
      >
        <span id={summaryId} className="truncate">
          {summary}
        </span>
        <span aria-hidden="true" className="size-2 shrink-0 -translate-y-0.5 rotate-45 border-b border-r" />
      </button>
      {open && (
        <div
          id={optionsId}
          role="dialog"
          aria-modal="false"
          aria-labelledby={labelId}
          className="absolute left-0 top-full z-30 mt-1 flex max-h-[min(70dvh,28rem)] w-[min(100vw-1.5rem,20rem)] min-w-0 flex-col rounded-xl border border-op-border bg-op-surface p-2 text-sm text-op-text shadow-lg sm:w-full sm:min-w-64"
        >
          <label className="sr-only" htmlFor={searchId}>
            {t("filterSearchLabel", { filter: t(labelKey) })}
          </label>
          <input
            id={searchId}
            ref={searchRef}
            type="search"
            autoComplete="off"
            placeholder={t("filterSearchPlaceholder")}
            className="mb-2 h-10 min-h-[2.5rem] w-full rounded-lg border border-op-border bg-op-bg px-3 text-sm text-op-text focus:outline-none focus:ring-2 focus:ring-op-accent"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <p className="sr-only" role="status" aria-live="polite">
            {query.trim()
              ? t("filterSearchResults", { count: resultsCount })
              : hiddenCount
                ? t("filterSelectedHidden", { count: hiddenCount })
                : t("filterSearchAllVisible")}
          </p>
          {hiddenCount > 0 && query.trim() ? (
            <p className="mb-1 px-2 text-xs text-op-muted">{t("filterSelectedHidden", { count: hiddenCount })}</p>
          ) : null}
          <div
            ref={listRef}
            role="listbox"
            aria-multiselectable="true"
            aria-labelledby={labelId}
            tabIndex={-1}
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
            onKeyDown={onListKeyDown}
          >
            {rows.map((row, i) => {
              if (row.kind === "selected-hidden") {
                return (
                  <div
                    key={`sel-${row.choice.value}`}
                    role="option"
                    aria-selected
                    data-filter-row
                    tabIndex={0}
                    className="flex min-h-10 items-center gap-2 px-2 text-op-muted"
                  >
                    <input type="checkbox" readOnly checked tabIndex={-1} aria-hidden />
                    {row.choice.label}
                  </div>
                );
              }
              if (row.kind === "all") {
                return (
                  <label
                    key="all"
                    data-filter-row
                    tabIndex={0}
                    className="flex min-h-10 cursor-pointer items-center gap-2 px-2"
                  >
                    <input type="checkbox" checked={!draft.length} onChange={() => setDraft([])} />
                    {t(allLabelKey)}
                  </label>
                );
              }
              const inherited = row.inherited;
              const contextOnly = row.contextOnly;
              const checked = inherited || draft.includes(row.choice.value);
              return (
                <label
                  key={`${row.choice.value}-${i}`}
                  data-filter-row
                  tabIndex={contextOnly ? -1 : 0}
                  className={`flex min-h-10 items-center gap-2 px-2 ${inherited || contextOnly ? "text-op-muted" : "cursor-pointer"}`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={inherited || contextOnly}
                    onChange={() => toggle(row.choice)}
                    tabIndex={-1}
                  />
                  {row.choice.label}
                </label>
              );
            })}
            {query.trim() && resultsCount === 0 && hiddenCount === 0 ? (
              <p className="px-2 py-3 text-op-muted" role="status">
                {t("filterNoResults")}
              </p>
            ) : null}
          </div>
          <div className="flex justify-between gap-2 border-t border-op-border pt-2">
            <button type="button" className="mp-btn mp-btn--secondary min-h-10" onClick={() => setDraft([])}>
              {t(clearLabelKey)}
            </button>
            <button
              type="button"
              className="mp-btn mp-btn--primary min-h-10"
              onClick={() => {
                close();
                onApply(draft);
              }}
            >
              {t("apply")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}