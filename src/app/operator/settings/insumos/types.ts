// El insumo tal como lo pinta la sección Insumos (lista, tabla y ficha).
// Vive aparte para que la tabla, las tarjetas y el cliente compartan la misma
// forma sin importarse entre sí.

import type { IngredientCostView } from "@/lib/erp/recipeData";
import type { MeasureKind } from "@/lib/erp/units";

export type Ingredient = IngredientCostView & {
  id: string;
  name: string;
  category: string | null;
  measureKind: MeasureKind;
  sku: string | null;
  barcode: string | null;
  /** Todos sus códigos (el principal y los adicionales), para buscar por cualquiera. */
  barcodes?: { barcode: string }[];
  notes: string | null;
  active: boolean;
  trackInventory: boolean;
  referencePriceCents: number | null;
  stockLevel?: { qtyBase: number; totalValueCents: number } | null;
  // A4 — punto de reorden y cantidad sugerida, en unidad base (null = sin
  // aviso / pedir hasta cubrir el punto).
  reorderPointBase: number | null;
  reorderQtyBase: number | null;
  /** Impuesto de COMPRA definido en su ficha (null = sin definir). */
  purchaseTaxIvaPct: number | null;
  purchaseTaxInc: boolean;
  _count: { supplierItems: number };
};
