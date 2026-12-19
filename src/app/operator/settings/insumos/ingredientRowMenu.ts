import type { RowMenuItem } from "../../inventario/RowActionsMenu";
import type { Ingredient } from "./types";

/**
 * Lo que va en el menú «⋯» de una fila de Insumos (tabla y tarjetas): Fusionar, Archivar
 * o Restaurar y, cuando hoy se puede, Eliminar. Mismas condiciones que tenían
 * los botones de la fila: ocupados mientras se archiva otro o corre una
 * acción masiva, y Eliminar solo si el servidor lo permite (abre la misma
 * confirmación de siempre).
 */
export function ingredientMenuItems(
  i: Ingredient,
  opts: {
    t: (key: string, values?: Record<string, string>) => string;
    togglingId: string | null;
    busy: boolean;
    deletable: ReadonlySet<string>;
    onMerge: (i: Ingredient) => void;
    onArchive: (i: Ingredient) => void;
    onDelete: (i: Ingredient) => void;
  },
): RowMenuItem[] {
  const { t, togglingId, busy, deletable, onArchive, onDelete } = opts;
  const locked = togglingId !== null || busy;
  return [
    ...(i.active ? [{ key: "merge", label: t("mergeAction"), disabled: locked, onSelect: () => opts.onMerge(i) }] : []),
    {
      key: "archive",
      label: togglingId === i.id ? t("saving") : t(i.active ? "archiveIngredient" : "restoreIngredient"),
      icon: i.active ? "archive" : "restore",
      tone: i.active ? "danger" : undefined,
      disabled: locked,
      onSelect: () => onArchive(i),
    },
    ...(deletable.has(i.id)
      ? [{ key: "delete", label: t("deleteIngredient"), icon: "trash" as const, tone: "danger" as const, disabled: locked, onSelect: () => onDelete(i) }]
      : []),
  ];
}
