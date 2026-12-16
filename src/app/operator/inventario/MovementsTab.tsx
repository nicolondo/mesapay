"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { MovementList } from "./MovementList";
import type { StockRow } from "./types";

/**
 * Pestaña Movimientos: el libro (append-only) más reciente primero, con
 * filtro por insumo (lo usa también «Ver movimientos» del menú de la
 * fila). La lista, su paginación y sus estados viven en `MovementList`,
 * que comparte con el panel «Movimientos» de Insumos.
 */
export function MovementsTab({
  ingredients,
  ingredientId,
  ingredientName = null,
  onIngredientChange,
  version,
  currency,
}: {
  ingredients: StockRow[];
  ingredientId: string | null;
  /** Nombre del insumo filtrado si se conoce (llega por `?insumo=`). */
  ingredientName?: string | null;
  onIngredientChange: (id: string | null) => void;
  /** Sube cuando se registra un movimiento: el historial cargado queda viejo. */
  version: number;
  currency: string;
}) {
  const t = useTranslations("opErp");
  // Nombre del insumo filtrado cuando ya no está en la lista (archivado sin saldo).
  const [loadedName, setLoadedName] = useState<string | null>(ingredientName);
  const selected = ingredientId ? ingredients.find((i) => i.id === ingredientId) : null;

  return (
    <div className="space-y-3">
      <div className="mp-inv-toolbar">
        <select
          value={ingredientId ?? ""}
          onChange={(e) => onIngredientChange(e.target.value || null)}
          aria-label={t("movFilterIngredient")}
          className="mp-inv-select mp-inv-select--wide"
        >
          <option value="">{t("movAllIngredients")}</option>
          {/* Un insumo filtrado que ya no está en la lista (p. ej. archivado
              sin saldo) sigue apareciendo como opción para poder verlo. */}
          {ingredientId && !selected && <option value={ingredientId}>{loadedName ?? ingredientId}</option>}
          {ingredients.map((i) => (
            <option key={i.id} value={i.id}>{i.name}</option>
          ))}
        </select>
        {ingredientId && (
          <button type="button" onClick={() => onIngredientChange(null)} className="mp-inv-clear">
            {t("clearFilters")}
          </button>
        )}
      </div>

      <MovementList
        key={ingredientId ?? "all"}
        variant="tab"
        ingredientId={ingredientId}
        version={version}
        currency={currency}
        emptyText={t(ingredientId ? "movementsEmptyFiltered" : "movementsEmpty")}
        onRows={(rows) => setLoadedName(rows[0]?.ingredient.name ?? ingredientName)}
      />
    </div>
  );
}
