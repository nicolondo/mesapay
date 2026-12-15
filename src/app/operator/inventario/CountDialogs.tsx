"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { AppDialog } from "@/components/ui/AppDialog";
import { ingredientMatchesSearch } from "@/lib/erp/ingredientSearch";
import { IngredientInlineForm, type IngredientConflict, type IngredientRef } from "../compras/shared";
import { InvIcon } from "./InventoryIcons";
import type { CountItemRow } from "./types";

/**
 * Elegir un insumo de ESTE conteo (para vincularle o pasarle un código).
 * Hoja compacta sobre el conteo: lo digitado en el conteo sigue ahí debajo.
 */
export function CountItemPicker({ title, intro, items, busy, onPick, onClose }: {
  title: string;
  intro: string;
  items: readonly CountItemRow[];
  busy: boolean;
  onPick: (item: CountItemRow) => void;
  onClose: () => void;
}) {
  const t = useTranslations("opErp");
  const [q, setQ] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const matches = useMemo(
    () => items.filter((item) => item.ingredient.active && item.ingredient.trackInventory && ingredientMatchesSearch(item.ingredient, q)).slice(0, 60),
    [items, q],
  );
  // Con teclado, el buscador queda listo; en táctil no se abre el teclado solo.
  useEffect(() => {
    if (!window.matchMedia("(pointer: fine)").matches) return;
    const frame = requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, []);

  return (
    <AppDialog label={title} onClose={() => { if (!busy) onClose(); }} dismissOnBackdrop={false} className="mp-sheet mp-sheet--md-center">
      <div className="flex max-h-[85dvh] flex-col">
        <div className="flex items-start justify-between gap-3 border-b border-op-border py-4 pl-5 pr-3 shrink-0">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
            <p className="mt-0.5 text-sm text-op-muted">{intro}</p>
          </div>
          <button type="button" onClick={onClose} disabled={busy} aria-label={t("closeSheet")} className="mp-icon-button shrink-0">
            <InvIcon name="close" size={20} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4">
          <input
            ref={inputRef}
            type="search"
            value={q}
            autoComplete="off"
            disabled={busy}
            onChange={(event) => setQ(event.target.value)}
            placeholder={t("countPickSearch")}
            aria-label={t("countPickSearch")}
            className="min-h-[44px] w-full rounded-lg border border-op-border-2 bg-op-surface px-3 text-sm focus:border-op-text/40 focus:outline-none disabled:opacity-50"
          />
          {matches.length === 0 ? (
            <p className="mt-3 text-sm text-op-muted">{t("emptyFiltered")}</p>
          ) : (
            <ul className="mp-tally-pick mt-3" style={{ maxHeight: "none" }}>
              {matches.map((item) => (
                <li key={item.id}>
                  <button type="button" disabled={busy} onClick={() => onPick(item)}>
                    <span className="min-w-0 flex-1 truncate">{item.ingredient.name}</span>
                    {item.ingredient.category && <span className="shrink-0 text-xs text-op-muted">{item.ingredient.category}</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </AppDialog>
  );
}

/**
 * «Nuevo insumo» sin salir del conteo. Reutiliza el alta rápida de Compras
 * (mismas validaciones y la misma API) con el código de barras, las
 * categorías que ya existen y las unidades de cada dimensión. Al crearlo, el
 * conteo lo suma con existencia 0 y deja lista su cantidad.
 */
export function CountNewIngredientDialog({ initialName, initialBarcode, categories, scopeCategories, onCreated, onCancel, conflictActions }: {
  initialName?: string;
  initialBarcode?: string;
  categories: readonly string[];
  /** Alcance del conteo: las categorías de sus insumos (null = sin categoría). */
  scopeCategories: ReadonlySet<string | null>;
  onCreated: (ingredient: IngredientRef) => void;
  onCancel: () => void;
  conflictActions: (conflict: IngredientConflict, busy: boolean) => React.ReactNode;
}) {
  const t = useTranslations("opErp");
  // Con una sola categoría en el conteo, el insumo nuevo se prellena con ella.
  const only = scopeCategories.size === 1 ? [...scopeCategories][0] : null;
  return (
    <AppDialog label={t("newIngredient")} onClose={onCancel} dismissOnBackdrop={false} className="mp-sheet mp-sheet--md-center">
      <div className="flex max-h-[85dvh] flex-col">
        <div className="flex items-start justify-between gap-3 border-b border-op-border py-4 pl-5 pr-3 shrink-0">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold tracking-tight">{t("newIngredient")}</h2>
            <p className="mt-0.5 text-sm text-op-muted">{t("countNewIngredientIntro")}</p>
          </div>
          <button type="button" onClick={onCancel} aria-label={t("cancel")} className="mp-icon-button shrink-0">
            <InvIcon name="close" size={20} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4">
        <IngredientInlineForm
          initialName={initialName}
          initialBarcode={initialBarcode}
          initialCategory={only ?? undefined}
          categories={categories}
          withBarcode
          showUnits
          categoryNote={(category) => (scopeCategories.size > 0 && !scopeCategories.has(category || null)
            ? t("countNewIngredientOutsideScope", { category: category || t("countNoCategory") })
            : null)}
          conflictActions={conflictActions}
          onCreated={onCreated}
          onCancel={onCancel}
        />
        </div>
      </div>
    </AppDialog>
  );
}

/**
 * «Agregar categorías» con el conteo andando: lista las categorías con
 * insumos que todavía no están en el conteo (incluida «Sin categoría») y
 * los trae todos al confirmar. Cada insumo congela su teórico al momento de
 * entrar, igual que al traer un insumo suelto.
 */
export function CountAddCategoriesDialog({ options, busy, onConfirm, onClose }: {
  options: readonly { category: string | null; missing: number }[];
  busy: boolean;
  onConfirm: (categories: (string | null)[]) => void;
  onClose: () => void;
}) {
  const t = useTranslations("opErp");
  const [selected, setSelected] = useState<ReadonlySet<string | null>>(new Set());

  function toggle(category: string | null) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(category)) next.delete(category);
      else next.add(category);
      return next;
    });
  }

  return (
    <AppDialog label={t("countAddCategoriesTitle")} onClose={() => { if (!busy) onClose(); }} dismissOnBackdrop={false} className="mp-sheet mp-sheet--md-center">
      <div className="flex max-h-[85dvh] flex-col">
        <div className="flex items-start justify-between gap-3 border-b border-op-border py-4 pl-5 pr-3 shrink-0">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold tracking-tight">{t("countAddCategoriesTitle")}</h2>
            <p className="mt-0.5 text-sm text-op-muted">{t("countAddCategoriesIntro")}</p>
          </div>
          <button type="button" onClick={onClose} disabled={busy} aria-label={t("closeSheet")} className="mp-icon-button shrink-0">
            <InvIcon name="close" size={20} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4">
          {options.length === 0 ? (
            <p className="text-sm text-op-muted">{t("countAddCategoriesEmpty")}</p>
          ) : (
            <div className="overflow-hidden rounded-2xl border border-op-border">
              {options.map((option) => (
                <label
                  key={option.category ?? "\u0000"}
                  className="flex min-h-[48px] cursor-pointer items-center gap-3 border-b border-op-border px-4 py-2.5 last:border-b-0 hover:bg-op-bg"
                >
                  <input
                    type="checkbox"
                    checked={selected.has(option.category)}
                    disabled={busy}
                    onChange={() => toggle(option.category)}
                    className="h-4 w-4 shrink-0 accent-ink"
                  />
                  <span className={"min-w-0 flex-1 truncate text-sm font-medium" + (option.category === null ? " italic text-op-muted" : "")}>
                    {option.category ?? t("countNoCategoryOption")}
                  </span>
                  <span className="shrink-0 text-xs tabular-nums text-op-muted">{t("countAddCategoriesMissing", { count: option.missing })}</span>
                </label>
              ))}
            </div>
          )}
        </div>
        <div className="flex items-center justify-end gap-3 border-t border-op-border px-5 py-3">
          <button type="button" onClick={onClose} disabled={busy} className="mp-btn mp-btn--secondary">{t("cancel")}</button>
          <button
            type="button"
            disabled={busy || selected.size === 0}
            onClick={() => onConfirm([...selected])}
            className="mp-btn mp-btn--primary"
          >
            {busy ? t("saving") : t("countAddCategoriesConfirm", { count: [...selected].reduce((sum, category) => sum + (options.find((option) => option.category === category)?.missing ?? 0), 0) })}
          </button>
        </div>
      </div>
    </AppDialog>
  );
}
