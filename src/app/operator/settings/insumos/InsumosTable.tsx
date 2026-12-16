"use client";

// La lista de Insumos en ESCRITORIO: una tabla densa, una fila por insumo
// (~38 px) con el encabezado fijo arriba. Reemplaza la tarjeta alta anterior,
// en la que cabían cuatro insumos por pantalla.
//
// Nada de lo que se veía antes se pierde: el origen del costo (promedio del
// inventario, compra recibida, referencia manual) y el precio de referencia
// pasan a un detalle que se abre con el botón del costo o con el teclado, y
// además viajan en el `title` de la celda.
//
// Accesibilidad: es una tabla de verdad (`<table>`, `<th scope>`), cada
// casilla tiene nombre accesible con el nombre del insumo y los encabezados
// que ordenan anuncian su dirección con `aria-sort`.

import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@/i18n/config";
import { formatMoney } from "@/lib/format";
import { REFERENCE_PRICE_QTY_BASE, referencePriceUnit } from "@/lib/erp/ingredientPrice";
import { BASE_UNIT_SYMBOL, type MeasureKind } from "@/lib/erp/units";
import type { IngredientSort, IngredientSortColumn } from "@/lib/erp/ingredientTable";
import type { EffectiveIngredientTax } from "@/lib/erp/ingredientTax";
import { IngredientCostSummary } from "./IngredientCostSummary";
import { useLineTaxLabel } from "./IngredientTaxPicker";
import type { Ingredient } from "./types";

/** Celda «Impuesto»: el definido, o el de la última compra atenuado, o «—». */
export function TaxCell({ tax }: { tax: EffectiveIngredientTax | null }) {
  const t = useTranslations("opErp");
  const label = useLineTaxLabel();
  if (!tax) return <span className="text-op-muted">{t("insTaxNone")}</span>;
  if (tax.origin === "ingredient") return <span>{label(tax.choice)}</span>;
  // Atenuado y con su origen al lado, en la MISMA línea: así todas las filas
  // miden lo mismo y caben más insumos por pantalla.
  return (
    <span className="text-op-muted" title={t("insTaxFromHistoryTitle")}>
      {label(tax.choice)}
      <span className="text-[10px]">{" · "}{t("insTaxFromHistory")}</span>
    </span>
  );
}

/** Texto del costo por kg/L/un, o null si no se sabe. */
export function costText(
  ingredient: Pick<Ingredient, "costPerBase" | "measureKind">,
  currency: string,
  locale: Locale,
): string | null {
  const { costPerBase, measureKind } = ingredient;
  if (typeof costPerBase !== "number") return null;
  const cents = Math.round(costPerBase * REFERENCE_PRICE_QTY_BASE);
  if (!Number.isSafeInteger(cents) || cents < 0) return null;
  return `${formatMoney(cents, { currency, locale, fractionDigits: 2 })}/${referencePriceUnit(measureKind)}`;
}

/**
 * Las columnas, con revelado progresivo: en un escritorio angosto (con la
 * barra lateral, 1024 px dejan ~710 px de ancho útil) mandan nombre,
 * impuesto, costo y acciones; categoría, unidad y proveedores aparecen
 * cuando hay sitio. Así la tabla nunca necesita scroll horizontal ni recorta
 * las acciones.
 *
 * El ESTADO no gasta una columna: sus etiquetas («Archivado», «No
 * inventariable») van junto al nombre, que es donde se leen. Ordenar por
 * estado lo cubre el filtro Activos / Archivados / Todos, que ya existe.
 */
const COLUMNS: {
  key: IngredientSortColumn;
  labelKey: string;
  align?: "right" | "center";
  /** Clases que la esconden mientras no haya ancho. */
  show?: string;
}[] = [
  { key: "name", labelKey: "insColName" },
  { key: "category", labelKey: "insColCategory", show: "hidden xl:table-cell" },
  { key: "measure", labelKey: "insColMeasure", show: "hidden xl:table-cell" },
  { key: "tax", labelKey: "insTaxColumn" },
  { key: "cost", labelKey: "insColCost", align: "right" },
  { key: "suppliers", labelKey: "insColSuppliers", align: "center", show: "hidden xl:table-cell" },
];

/**
 * Ancho real disponible: la barra lateral del operador se come ~250 px, así
 * que 1440 px dejan ~1110 px de tabla. «Proveedores» tiene columna propia
 * desde xl; por debajo el dato va PEGADO AL NOMBRE, en la misma línea y sin
 * encogerse, de modo que «sin proveedores» nunca desaparece de la lista
 * (es lo que se veía antes de la tabla). En una sola línea para que la fila
 * siga midiendo ~33 px: una segunda línea costaba tres insumos por pantalla.
 */

const CELL = "px-2 py-1 align-middle";

export function InsumosTable({
  rows,
  taxOf,
  currency,
  selected,
  sort,
  expanded,
  busy,
  togglingId,
  deletable,
  onToggleSort,
  onToggleRow,
  onToggleAll,
  allSelected,
  onExpand,
  onEdit,
  onMovements,
  onArchive,
  onDelete,
}: {
  rows: Ingredient[];
  taxOf: (i: Ingredient) => EffectiveIngredientTax | null;
  currency: string;
  selected: ReadonlySet<string>;
  sort: IngredientSort;
  /** Fila con el detalle del costo abierto. */
  expanded: string | null;
  busy: boolean;
  togglingId: string | null;
  deletable: ReadonlySet<string>;
  onToggleSort: (column: IngredientSortColumn) => void;
  /** `shift` viene del evento: selecciona el tramo desde la última marcada. */
  onToggleRow: (id: string, shift: boolean) => void;
  onToggleAll: () => void;
  allSelected: boolean;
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
    <div className="bg-op-surface border border-op-border rounded-2xl overflow-x-auto">
      <table className="w-full text-sm border-collapse" aria-label={t("insTableLabel")}>
        <thead className="sticky top-0 z-10 bg-op-bg/95 border-b border-op-border">
          <tr>
            <th scope="col" className="w-9 px-2 py-1.5">
              <input
                type="checkbox"
                checked={allSelected}
                onChange={onToggleAll}
                aria-label={t("bulkSelectAll")}
                className="accent-terracotta w-4 h-4 align-middle"
              />
            </th>
            {COLUMNS.map((col) => {
              const active = sort.column === col.key;
              return (
                <th
                  key={col.key}
                  scope="col"
                  aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}
                  className={
                    "px-2 py-1.5 font-mono text-[10px] tracking-[0.12em] uppercase text-op-muted " +
                    (col.show ? col.show + " " : "") +
                    (col.align === "right" ? "text-right" : col.align === "center" ? "text-center" : "text-left")
                  }
                >
                  <button
                    type="button"
                    onClick={() => onToggleSort(col.key)}
                    aria-label={t("insSortBy", { column: t(col.labelKey) })}
                    className="inline-flex items-center gap-1 hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 uppercase"
                  >
                    {t(col.labelKey)}
                    <span aria-hidden className={active ? "" : "opacity-0"}>
                      {sort.dir === "asc" ? "▲" : "▼"}
                    </span>
                  </button>
                </th>
              );
            })}
            <th scope="col" className="px-2 py-1.5 text-right font-mono text-[10px] tracking-[0.12em] uppercase text-op-muted">
              {t("insColActions")}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((i) => {
            const cost = costText(i, currency, locale);
            const isSelected = selected.has(i.id);
            const isOpen = expanded === i.id;
            return [
              <tr
                key={i.id}
                className={
                  "border-b border-op-border " +
                  (isSelected ? "bg-terracotta/5 " : "") +
                  (i.active ? "" : "opacity-60")
                }
              >
                <td className={CELL}>
                  <input
                    type="checkbox"
                    checked={isSelected}
                    // El rango necesita saber si venía Shift; `onChange` no lo
                    // trae, así que la decisión se toma en el click/keydown y
                    // `onChange` queda sin efecto (pero presente, por React).
                    onClick={(e) => onToggleRow(i.id, e.shiftKey)}
                    onKeyDown={(e) => {
                      if (e.key !== " ") return;
                      e.preventDefault();
                      onToggleRow(i.id, e.shiftKey);
                    }}
                    onChange={() => {}}
                    aria-label={t("bulkSelectRow", { name: i.name })}
                    className="accent-terracotta w-4 h-4 align-middle"
                  />
                </td>
                <td className={CELL + " max-w-[10rem] xl:max-w-[14rem] 2xl:max-w-[22rem]"}>
                  <button
                    type="button"
                    onClick={() => onEdit(i)}
                    className="flex w-full items-baseline gap-2 text-left hover:underline focus-visible:outline-2 focus-visible:outline-offset-2"
                  >
                    <span className="min-w-0 truncate">
                    <span className="font-medium">{i.name}</span>
                    {(i.sku || i.barcode) && (
                      <span className="ml-2 text-[11px] text-op-muted font-mono">{i.sku ?? i.barcode}</span>
                    )}
                    {/* El estado, junto al nombre: no gasta una columna. */}
                    {!i.active && (
                      <span className="ml-2 px-1.5 py-0.5 rounded-full bg-paper text-op-muted text-[10px] font-medium">
                        {t("ingredientArchivedBadge")}
                      </span>
                    )}
                    {i.trackInventory === false && (
                      <span className="ml-2 px-1.5 py-0.5 rounded-full bg-paper text-op-muted text-[10px] font-medium">
                        {t("nonInventoriable")}
                      </span>
                    )}
                    </span>
                    {/* Proveedores, mientras su columna no quepa (ver arriba). */}
                    <span className="xl:hidden shrink-0 text-[10px] text-op-muted">
                      {t("supplierCount", { count: i._count.supplierItems })}
                    </span>
                  </button>
                </td>
                <td className={CELL + " hidden xl:table-cell text-op-muted max-w-[10rem] truncate"}>
                  {i.category ?? t("noCategory")}
                </td>
                <td className={CELL + " hidden xl:table-cell text-op-muted whitespace-nowrap"}>{dimName(i.measureKind)}</td>
                <td className={CELL + " whitespace-nowrap"}>
                  <TaxCell tax={taxOf(i)} />
                </td>
                <td className={CELL + " text-right whitespace-nowrap"}>
                  <button
                    type="button"
                    onClick={() => onExpand(isOpen ? null : i.id)}
                    aria-expanded={isOpen}
                    aria-label={t("insRowDetails", { name: i.name })}
                    title={cost ?? t("ingredientCostMissing")}
                    className="tabular-nums hover:underline focus-visible:outline-2 focus-visible:outline-offset-2"
                  >
                    {cost ?? <span className="text-op-muted">{t("insTaxNone")}</span>}
                  </button>
                </td>
                <td className={CELL + " hidden xl:table-cell text-center tabular-nums text-op-muted"}>
                  {i._count.supplierItems}
                </td>
                {/* Las acciones bajan a una segunda línea solo si no caben (escritorio angosto): nunca se recortan. */}
                <td className={CELL + " text-right"}>
                  {onMovements && (
                    <button
                      type="button"
                      onClick={(e) => onMovements(i, e.currentTarget)}
                      aria-label={t("insMovActionNamed", { name: i.name })}
                      className="px-1.5 py-1 rounded-full text-[11px] font-medium hover:bg-op-bg focus-visible:outline-2 focus-visible:outline-offset-2"
                    >
                      {t("insMovAction")}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onEdit(i)}
                    aria-label={t("editIngredientNamed", { name: i.name })}
                    className="px-1.5 py-1 rounded-full text-[11px] font-medium hover:bg-op-bg focus-visible:outline-2 focus-visible:outline-offset-2"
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
                      "px-1.5 py-1 rounded-full text-[11px] font-medium disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 " +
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
                      className="px-1.5 py-1 rounded-full text-[11px] font-medium text-danger hover:bg-danger/10 disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2"
                    >
                      {t("deleteIngredient")}
                    </button>
                  )}
                </td>
              </tr>,
              // Detalle del costo: lo que la tarjeta alta mostraba siempre.
              isOpen ? (
                <tr key={i.id + ":detail"} className="border-b border-op-border bg-op-bg/40">
                  <td className="px-2 py-2" />
                  <td colSpan={7} className="px-2 py-2">
                    <IngredientCostSummary ingredient={i} currency={currency} />
                    <div className="text-xs text-op-muted mt-1">
                      {i.referencePriceCents != null
                        ? t("ingredientReferenceSummary", {
                            price: formatMoney(i.referencePriceCents, { currency, locale, fractionDigits: 2 }),
                            unit: referencePriceUnit(i.measureKind),
                          })
                        : t("ingredientReferenceUnset")}
                    </div>
                  </td>
                </tr>
              ) : null,
            ];
          })}
        </tbody>
      </table>
    </div>
  );
}
