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
  const panelRef = useRef<HTMLDivElement>(null);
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

  const hiddenCount = rows.filter((r) => r.kind === "selected-hidden").length;
  const resultsCount = countFilterResults(rows);

  // Teclado: ↓/↑ recorren buscador y filas; Espacio o Enter marcan la fila
  // enfocada; Enter en el buscador aplica; Escape cierra sin aplicar.
  function focusables() {
    return Array.from(listRef.current?.querySelectorAll<HTMLElement>("[data-filter-row]:not([aria-disabled='true'])") ?? []);
  }

  function apply() {
    close();
    onApply(draft);
  }


  function toggleRow(index: number) {
    const row = rows[index];
    if (!row) return;
    if (row.kind === "all") setDraft([]);
    else if (row.kind === "selected-hidden") {
      // Al quitarlo, la fila desaparece: el foco pasa a la vecina (o al
      // buscador) para que el teclado y Escape sigan funcionando.
      const items = focusables();
      const at = items.findIndex((el) => Number(el.dataset.rowIndex) === index);
      setDraft((ids) => ids.filter((id) => id !== row.choice.value));
      requestAnimationFrame(() => {
        const after = focusables();
        (after[Math.min(Math.max(at, 0), after.length - 1)] ?? searchRef.current)?.focus();
      });
    }
    else if (!row.contextOnly && !row.inherited) toggle(row.choice);
  }

  function onSearchKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusables()[0]?.focus();
    } else if (e.key === "Enter") {
      e.preventDefault();
      apply();
    }
  }

  function onListKeyDown(e: React.KeyboardEvent) {
    if (!open) return;
    if (e.key === "Escape") {
      e.preventDefault();
      close();
      return;
    }
    const items = focusables();
    const idx = items.findIndex((el) => el === document.activeElement);
    if (e.key === " " || e.key === "Enter") {
      if (idx < 0) return;
      e.preventDefault();
      // La fila sabe su posición en `rows`: con seleccionados ocultos por la
      // búsqueda, el orden de los elementos enfocables no es el de las opciones.
      toggleRow(Number(items[idx]!.dataset.rowIndex));
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    if (e.key === "ArrowUp" && idx <= 0) {
      searchRef.current?.focus();
      return;
    }
    const next = e.key === "ArrowDown" ? Math.min(idx + 1, items.length - 1) : idx - 1;
    items[next]?.focus();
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
        className="flex h-10 min-h-[2.5rem] w-full items-center justify-between gap-2 rounded-xl border border-op-border bg-op-surface px-3 text-base"
        // Igual que los <select> vecinos: las reglas del shell dejan los
        // botones con radio 10 px y los selects heredan el color atenuado.
        style={{ borderRadius: "var(--r-xl)", color: "inherit" }}
        onClick={() => {
          if (!open) {
            setDraft(selected);
            setQuery("");
            setOpen(true);
            queueMicrotask(() => searchRef.current?.focus());
            // En el celular el panel puede quedar por debajo del borde:
            // traerlo a la vista con «Limpiar» y «Aplicar».
            requestAnimationFrame(() => panelRef.current?.scrollIntoView({ block: "nearest" }));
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
          ref={panelRef}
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
            onKeyDown={onSearchKeyDown}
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
                    data-row-index={i}
                    tabIndex={0}
                    className="flex min-h-10 cursor-pointer items-center gap-2 px-2 text-op-muted"
                    onClick={() => toggleRow(i)}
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
                    role="option"
                    aria-selected={!draft.length}
                    data-filter-row
                    data-row-index={i}
                    tabIndex={0}
                    className="flex min-h-10 cursor-pointer items-center gap-2 px-2"
                  >
                    <input type="checkbox" checked={!draft.length} onChange={() => setDraft([])} tabIndex={-1} />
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
                  role="option"
                  aria-selected={checked}
                  aria-disabled={inherited || contextOnly || undefined}
                  data-filter-row
                  data-row-index={i}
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
              onClick={apply}
            >
              {t("apply")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}