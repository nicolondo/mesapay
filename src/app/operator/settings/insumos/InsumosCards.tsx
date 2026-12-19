"use client";

// La lista de Insumos en CELULAR y TABLETA: una tarjeta compacta por insumo
// (nombre e impuesto; lo esencial; costo y acciones), no la tabla apretada.
// Desde 1024 px manda `InsumosTable`. Cuando la lista tiene ancho de sobra
// (tableta sin menú lateral, ~1000 px con él) las tarjetas van en dos
// columnas: se mide la LISTA, no la pantalla, porque el menú lateral se come
// ~250 px.

import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@/i18n/config";
import { formatMoney } from "@/lib/format";
import { referencePriceUnit } from "@/lib/erp/ingredientPrice";
import { BASE_UNIT_SYMBOL, type MeasureKind } from "@/lib/erp/units";
import type { EffectiveIngredientTax } from "@/lib/erp/ingredientTax";
import { IngredientCostSummary } from "./IngredientCostSummary";
import { RowActionsMenu } from "../../inventario/RowActionsMenu";
import { ingredientMenuItems } from "./ingredientRowMenu";
import { TaxCell, costText } from "./InsumosTable";
import type { Ingredient } from "./types";

export function InsumosCards({
  rows,
  allSelected,
  onToggleAll,
  taxOf,
  currency,
  selected,
  expanded,
  busy,
  togglingId,
  deletable,
  onToggleRow,
  onExpand,
  onEdit,
  onMovements,
  onMerge,
  onArchive,
  onDelete,
}: {
  rows: Ingredient[];
  allSelected: boolean;
  onToggleAll: () => void;
  taxOf: (i: Ingredient) => EffectiveIngredientTax | null;
  currency: string;
  selected: ReadonlySet<string>;
  expanded: string | null;
  busy: boolean;
  togglingId: string | null;
  deletable: ReadonlySet<string>;
  onToggleRow: (id: string, shift: boolean) => void;
  onExpand: (id: string | null) => void;
  onEdit: (i: Ingredient) => void;
  /** «Movimientos»: el kardex del insumo (solo con el módulo Inventario). */
  onMovements?: (i: Ingredient, opener: HTMLElement) => void;
  onMerge: (i: Ingredient) => void;
  onArchive: (i: Ingredient) => void;
  onDelete: (i: Ingredient) => void;
}) {
  const t = useTranslations("opErp");
  const locale = useLocale() as Locale;
  const dimName = (kind: MeasureKind) =>
    `${t({ mass: "dimMass", volume: "dimVolume", count: "dimCount" }[kind])} (${BASE_UNIT_SYMBOL[kind]})`;

  return (
    <div className="@container bg-op-surface border border-op-border rounded-2xl overflow-hidden">
      {/* En la tabla «seleccionar todos los visibles» vive en el encabezado;
          las tarjetas no tienen encabezado, así que va aquí: en una pantalla
          táctil es la única forma de marcar todo (no hay Shift). */}
      <label className="flex items-center gap-3 px-3 py-2 border-b border-op-border bg-op-bg/40 cursor-pointer">
        <input
          type="checkbox"
          checked={allSelected}
          onChange={onToggleAll}
          className="accent-terracotta w-5 h-5"
          aria-label={t("bulkSelectAll")}
        />
        <span className="text-[11px] text-op-muted">{t("bulkSelectAll")}</span>
      </label>
      {/* -mb-px: el borde inferior de la última fila queda bajo el del recuadro. */}
      <ul className="grid -mb-px @2xl:grid-cols-2">
      {rows.map((i) => {
        const cost = costText(i, currency, locale);
        const isOpen = expanded === i.id;
        return (
          <li
            key={i.id}
            className={
              "flex min-w-0 items-start gap-2 px-3 py-2 border-b border-op-border @2xl:odd:border-r " +
              (selected.has(i.id) ? "bg-terracotta/5 " : "") +
              (i.active ? "" : "opacity-60")
            }
          >
            <input
              type="checkbox"
              checked={selected.has(i.id)}
              onClick={(e) => onToggleRow(i.id, e.shiftKey)}
              onKeyDown={(e) => {
                if (e.key !== " ") return;
                e.preventDefault();
                onToggleRow(i.id, e.shiftKey);
              }}
              onChange={() => {}}
              aria-label={t("bulkSelectRow", { name: i.name })}
              className="accent-terracotta w-5 h-5 shrink-0 mt-2"
            />
            <div className="flex-1 min-w-0">
              {/* Línea 1: nombre + impuesto. */}
              <div className="flex items-baseline justify-between gap-2 min-w-0">
                <button
                  type="button"
                  onClick={() => onEdit(i)}
                  className="min-w-0 flex-1 text-left min-h-[32px] focus-visible:outline-2 focus-visible:outline-offset-2"
                >
                  <span className="text-sm font-medium block truncate">{i.name}</span>
                </button>
                <span className="text-[11px] shrink-0 text-right leading-tight">
                  <TaxCell tax={taxOf(i)} />
                </span>
              </div>
              {/* Línea 2: lo esencial, sin acciones encima que lo corten. */}
              <div className="truncate text-[11px] text-op-muted">
                {[
                  i.category ?? t("noCategory"),
                  dimName(i.measureKind),
                  ...(i.trackInventory === false ? [t("nonInventoriable")] : []),
                  ...(i.active ? [] : [t("ingredientArchivedBadge")]),
                  // El número de proveedores, como en la lista anterior.
                  t("supplierCount", { count: i._count.supplierItems }),
                ].join(" · ")}
              </div>
              {/* Línea 3: el costo (abre el detalle) a la izquierda; Movimientos,
                  Editar y «⋯» (Archivar/Restaurar, Eliminar) a la derecha. */}
              <div className="flex items-center gap-1 text-[11px] text-op-muted min-w-0">
                <button
                  type="button"
                  onClick={() => onExpand(isOpen ? null : i.id)}
                  aria-expanded={isOpen}
                  aria-label={t("insRowDetails", { name: i.name })}
                  className="min-w-0 truncate tabular-nums underline underline-offset-2 min-h-[32px] -ml-1 px-1 text-left"
                >
                  {cost ?? t("ingredientCostMissing")}
                </button>
                <span className="ml-auto flex shrink-0 items-center gap-1">
                  {onMovements && (
                    <button
                      type="button"
                      onClick={(e) => onMovements(i, e.currentTarget)}
                      aria-label={t("insMovActionNamed", { name: i.name })}
                      className="min-h-[32px] px-1.5 rounded-full font-medium text-op-text hover:bg-op-bg"
                    >
                      {t("insMovAction")}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onEdit(i)}
                    aria-label={t("editIngredientNamed", { name: i.name })}
                    className="min-h-[32px] px-1.5 rounded-full font-medium text-op-text hover:bg-op-bg"
                  >
                    {t("editIngredientAction")}
                  </button>
                  <RowActionsMenu
                    label={t("rowActionsLabel", { name: i.name })}
                    items={ingredientMenuItems(i, { t, togglingId, busy, deletable, onMerge, onArchive, onDelete })}
                    className="h-8! w-8!"
                  />
                </span>
              </div>
              {isOpen && (
                <div className="mt-2 space-y-1">
                  <IngredientCostSummary ingredient={i} currency={currency} />
                  <div className="text-xs text-op-muted">
                    {i.referencePriceCents != null
                      ? t("ingredientReferenceSummary", {
                          price: formatMoney(i.referencePriceCents, { currency, locale, fractionDigits: 2 }),
                          unit: referencePriceUnit(i.measureKind),
                        })
                      : t("ingredientReferenceUnset")}
                  </div>
                </div>
              )}
            </div>
          </li>
        );
      })}
      </ul>
    </div>
  );
}
