// Alta rápida de un insumo desde la orden de compra. El formulario devuelve
// un insumo NUEVO o, con «Usar este», uno que YA estaba en la lista: en ese
// caso se reutiliza el de la lista (sin duplicarlo ni perder su precio de
// referencia ni su impuesto).
import type { MeasureKind } from "@/lib/erp/units";
import type { OcIngredient } from "./draft";

export function mergeCreatedIngredient(
  list: OcIngredient[],
  ingredient: { id: string; name: string; measureKind: MeasureKind },
): { list: OcIngredient[]; item: OcIngredient } {
  const existing = list.find((item) => item.id === ingredient.id);
  if (existing) return { list, item: existing };
  const item: OcIngredient = { id: ingredient.id, name: ingredient.name, measureKind: ingredient.measureKind, referencePriceCents: null };
  return { list: [...list, item], item };
}
