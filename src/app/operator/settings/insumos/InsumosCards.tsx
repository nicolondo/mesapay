"use client";

// La lista de Insumos en CELULAR: una tarjeta compacta de dos líneas por
// insumo (nombre + lo esencial, con el impuesto a la vista), no la tabla
// apretada. Desde 768 px manda `InsumosTable`.

import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@/i18n/config";
import { formatMoney } from "@/lib/format";
import { referencePriceUnit } from "@/lib/erp/ingredientPrice";
import { BASE_UNIT_SYMBOL, type MeasureKind } from "@/lib/erp/units";
import type { EffectiveIngredientTax } from "@/lib/erp/ingredientTax";
import { IngredientCostSummary } from "./IngredientCostSummary";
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
  onArchive: (i: Ingredient) => void;
  onDelete: (i: Ingredient) => void;
}) {
  const t = useTranslations("opErp");
  const locale = useLocale() as Locale;
  const dimName = (kind: MeasureKind) =>
    `${t({ mass: "dimMass", volume: "dimVolume", count: "dimCount" }[kind])} (${BASE_UNIT_SYMBOL[kind]})`;

  return (
    <div className="bg-op-surface border border-op-border rounded-2xl overflow-hidden">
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
      <ul>
      {rows.map((i) => {
        const cost = costText(i, currency, locale);
        const isOpen = expanded === i.id;
        return (
          <li
            key={i.id}
            className={
              "flex items-start gap-2 px-3 py-2 border-b border-op-border last:border-b-0 " +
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
              {/* Línea 2: lo esencial + el costo, que abre el detalle. */}
              {/* Si las acciones no caben junto a los datos, bajan a su propia línea (nunca tapan los datos). */}
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-[11px] text-op-muted min-w-0">
                <span className="truncate min-w-0 grow basis-[7rem]">
                  {[
                    i.category ?? t("noCategory"),
                    dimName(i.measureKind),
                    ...(i.trackInventory === false ? [t("nonInventoriable")] : []),
                    ...(i.active ? [] : [t("ingredientArchivedBadge")]),
                    // El número de proveedores, como en la lista anterior.
                    t("supplierCount", { count: i._count.supplierItems }),
                  ].join(" · ")}
                </span>
                <span className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-x-1">
                  <button
                    type="button"
                    onClick={() => onExpand(isOpen ? null : i.id)}
                    aria-expanded={isOpen}
                    aria-label={t("insRowDetails", { name: i.name })}
                    className="tabular-nums underline underline-offset-2 min-h-[32px] px-1"
                  >
                    {cost ?? t("ingredientCostMissing")}
                  </button>
                  {/* Editar y Archivar, a la vista como antes de la tabla. */}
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
                  <button
                    type="button"
                    onClick={() => onArchive(i)}
                    disabled={togglingId !== null || busy}
                    aria-label={t(i.active ? "archiveIngredientNamed" : "restoreIngredientNamed", { name: i.name })}
                    aria-busy={togglingId === i.id}
                    className={
                      "min-h-[32px] px-1.5 rounded-full font-medium disabled:opacity-40 " +
                      (i.active ? "text-danger hover:bg-danger/10" : "text-ok hover:bg-ok/10")
                    }
                  >
                    {togglingId === i.id ? t("saving") : t(i.active ? "archiveIngredient" : "restoreIngredient")}
                  </button>
                  {deletable.has(i.id) && (
                    <button
                      type="button"
                      onClick={() => onDelete(i)}
                      disabled={togglingId !== null || busy}
                      aria-label={t("deleteIngredientNamed", { name: i.name })}
                      className="min-h-[32px] px-1.5 rounded-full font-medium text-danger hover:bg-danger/10 disabled:opacity-40"
                    >
                      {t("deleteIngredient")}
                    </button>
                  )}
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
