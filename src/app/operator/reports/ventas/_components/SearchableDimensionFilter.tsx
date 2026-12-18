"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import {
  buildDimensionFilterRows,
  countFilterResults,
  focusedRowIndex,
  selectionSummary,
  toggleDraft,
  type DimensionChoice,
  type FilterRow,
} from "@/lib/salesAnalysis/dimensionFilterRows";
import { MAX_DIMENSION_FILTER_IDS } from "@/lib/salesAnalysis/filters";

function isHierarchical(choices: DimensionChoice[]): boolean {
  return choices.some((c) => c.parentId !== null);
}

/** ¿Se puede marcar o desmarcar esta fila? (las heredadas y de contexto, no). */
function selectable(row: FilterRow) {
  return row.kind !== "separator" && (row.kind !== "option" || (!row.inherited && !row.contextOnly));
}

/**
 * Lista de opciones: un `listbox` multiselección con `role="option"` por
 * fila. La casilla es sólo visual (`aria-hidden`, sin eventos de puntero):
 * el clic y el foco son de la fila, así que el teclado sigue funcionando
 * después de usar el ratón. Un único punto de tabulación (foco itinerante);
 * las filas heredadas o de contexto no reciben foco.
 */
export function FilterOptionList({
  rows,
  draft,
  allLabel,
  outsideLabel,
  labelledBy,
  activeIndex,
  listRef,
  onToggle,
  onFocusRow,
  onKeyDown,
}: {
  rows: FilterRow[];
  draft: string[];
  allLabel: string;
  outsideLabel: string;
  labelledBy: string;
  /** Fila con el punto de tabulación; null = la primera seleccionable. */
  activeIndex: number | null;
  listRef?: React.Ref<HTMLDivElement>;
  onToggle: (index: number) => void;
  onFocusRow: (index: number) => void;
  onKeyDown?: (e: React.KeyboardEvent) => void;
}) {
  const firstSelectable = rows.findIndex(selectable);
  const tabStop = activeIndex !== null && rows[activeIndex] && selectable(rows[activeIndex]) ? activeIndex : firstSelectable;
  return (
    <div
      ref={listRef}
      role="listbox"
      aria-multiselectable="true"
      aria-labelledby={labelledBy}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
      onKeyDown={onKeyDown}
    >
      {rows.map((row, i) => {
        if (row.kind === "separator") {
          return <hr key={`sep-${i}`} className="my-1 border-0 border-t border-op-border" role="presentation" />;
        }
        const enabled = selectable(row);
        const checked = row.kind === "all" ? !draft.length
          : row.kind === "selected-hidden" ? true
          : row.inherited || draft.includes(row.choice.value);
        const muted = row.kind === "selected-hidden" || (row.kind === "option" && (row.inherited || row.contextOnly));
        const outside = row.kind !== "all" && row.choice.outside;
        return (
          <div
            key={`${row.kind}-${row.choice.value}-${i}`}
            role="option"
            aria-selected={checked}
            aria-disabled={enabled ? undefined : true}
            data-filter-row
            data-row-index={i}
            tabIndex={enabled ? (i === tabStop ? 0 : -1) : undefined}
            className={`flex min-h-10 items-center gap-2 rounded-md px-2 focus:bg-op-bg focus:outline-none focus-visible:ring-2 focus-visible:ring-op-accent ${muted ? "text-op-muted" : ""} ${enabled ? "cursor-pointer" : ""}`}
            onClick={enabled ? () => onToggle(i) : undefined}
            onFocus={() => onFocusRow(i)}
          >
            <input type="checkbox" readOnly checked={checked} tabIndex={-1} aria-hidden="true" className="pointer-events-none" />
            <span className="min-w-0">
              {row.kind === "all" ? allLabel : row.choice.label}
              {outside && <span className="block text-xs text-op-muted">{outsideLabel}</span>}
            </span>
          </div>
        );
      })}
    </div>
  );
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
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [limited, setLimited] = useState(false);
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

  function apply() {
    close();
    onApply(draft);
  }

  const summary = selectionSummary(choices, selected, {
    all: t(allLabelKey),
    count: (count) => t(countLabelKey, { count }),
  });

  const rows = useMemo(
    () => buildDimensionFilterRows({ choices, draft, applied: selected, query, hierarchical, allLabel: t(allLabelKey) }),
    [choices, draft, selected, hierarchical, query, t, allLabelKey],
  );
  const hiddenCount = rows.filter((r) => r.kind === "selected-hidden").length;
  const resultsCount = countFilterResults(rows);

  // Teclado: ↓/↑ recorren buscador y filas; Espacio o Enter marcan la fila
  // enfocada; Enter en el buscador aplica; Escape cierra sin aplicar.
  function focusables() {
    return Array.from(listRef.current?.querySelectorAll<HTMLElement>("[data-filter-row]:not([aria-disabled='true'])") ?? []);
  }

  function toggleRow(index: number) {
    const row = rows[index];
    if (!row || !selectable(row)) return;
    if (row.kind === "all") {
      setDraft([]);
      setLimited(false);
      return;
    }
    if (row.kind !== "option" && row.kind !== "selected-hidden") return;
    const next = toggleDraft(draft, row.choice, choices, { hierarchical, max: MAX_DIMENSION_FILTER_IDS });
    setLimited(next.limited);
    if (next.draft === draft) return;
    if (row.kind === "selected-hidden") {
      // Al quitarlo, la fila desaparece: el foco pasa a la vecina (o al
      // buscador) para que el teclado y Escape sigan funcionando.
      const items = focusables();
      const at = items.findIndex((el) => Number(el.dataset.rowIndex) === index);
      requestAnimationFrame(() => {
        const after = focusables();
        (after[Math.min(Math.max(at, 0), after.length - 1)] ?? searchRef.current)?.focus();
      });
    }
    setDraft(next.draft);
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
    const idx = focusedRowIndex(items, document.activeElement);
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
        const next = e.relatedTarget;
        // WebKit (iPhone/Safari) no enfoca el botón pulsado: manda el foco a un
        // ancestro (p. ej. <main>). Cerrar aquí desmontaba el panel antes del click.
        if (next && !e.currentTarget.contains(next) && !next.contains(e.currentTarget)) setOpen(false);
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
            setActiveIndex(null);
            setLimited(false);
            setOpen(true);
            queueMicrotask(() => {
              searchRef.current?.focus();
              if (listRef.current) listRef.current.scrollTop = 0;
            });
            // En el celular el panel puede quedar por debajo del borde:
            // traerlo a la vista con «Limpiar» y «Aplicar».
            requestAnimationFrame(() => {
              panelRef.current?.scrollIntoView({ block: "nearest" });
              if (listRef.current) listRef.current.scrollTop = 0;
            });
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
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(null);
            }}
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
          {limited ? (
            <p className="mb-1 px-2 text-xs text-op-muted" role="alert">{t("filterLimit", { max: MAX_DIMENSION_FILTER_IDS })}</p>
          ) : null}
          <FilterOptionList
            rows={rows}
            draft={draft}
            allLabel={t(allLabelKey)}
            outsideLabel={t("filterOutsideCategory")}
            labelledBy={labelId}
            activeIndex={activeIndex}
            listRef={listRef}
            onToggle={toggleRow}
            onFocusRow={setActiveIndex}
            onKeyDown={onListKeyDown}
          />
          {query.trim() && resultsCount === 0 && hiddenCount === 0 ? (
            <p className="px-2 py-3 text-op-muted" role="status">
              {t("filterNoResults")}
            </p>
          ) : null}
          <div className="flex justify-between gap-2 border-t border-op-border pt-2">
            <button
              type="button"
              className="mp-btn mp-btn--secondary min-h-10"
              onClick={() => {
                setDraft([]);
                setLimited(false);
              }}
            >
              {t(clearLabelKey)}
            </button>
            <button type="button" className="mp-btn mp-btn--primary min-h-10" onClick={apply}>
              {t("apply")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
