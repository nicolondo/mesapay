import type { LineTaxChoice } from "@/lib/erp/purchaseLineTax";
import type { LineIssue, LineIssues, OcCol, OcLine, OcOption } from "./draft";
import type { DerivedLineTax } from "./lineTax";

/** Lo que la tabla y las tarjetas necesitan del formulario. */
export type LineCtl = {
  currency: string;
  taxRates: number[];
  options: readonly OcOption[];
  /** Problemas que ya se muestran (celda tocada o intento de guardar). */
  visibleIssues: (l: OcLine) => LineIssues;
  /** Fila anterior con el mismo insumo (aviso de repetido), o null. */
  duplicateOf: (l: OcLine) => { line: OcLine; index: number } | null;
  /** Descuento propio y consumo de la fila (si está completa). */
  amounts: (key: number) => { lineDiscountCents: number; incCents: number } | null;
  pick: (key: number, o: OcOption) => void;
  createIngredient: (key: number, text: string) => void;
  patch: (key: number, patch: Partial<OcLine>) => void;
  setUnit: (key: number, unit: string) => void;
  /**
   * El impuesto DERIVADO de la fila, o null si todavía no se puede saber
   * (falta el mapa del proveedor activo). Las vistas no guardan ni calculan
   * el impuesto: lo piden aquí cada vez que pintan.
   */
  tax: (l: OcLine) => DerivedLineTax | null;
  setTax: (key: number, choice: LineTaxChoice) => void;
  /** El operador escribe el importe (o el %) del consumo: pasa a «editado». */
  setInc: (key: number, incRaw: string, incIsPct: boolean) => void;
  /** Devuelve la fila a su impuesto SUGERIDO, sin tocar nada más. */
  useSuggestedTax: (key: number) => void;
  /** Lo que la regla propondría hoy para esa fila (para ofrecerlo). */
  suggestedTax: (l: OcLine) => LineTaxChoice | null;
  remove: (key: number) => void;
  merge: (targetKey: number, sourceKey: number) => void;
  touch: (key: number, col: OcCol) => void;
};

export const ISSUE_KEYS: Record<LineIssue, string> = {
  itemRequired: "ocErrItemRequired",
  qtyRequired: "ocErrQtyRequired",
  qtyInvalid: "errContentInvalid",
  qtyWhole: "ocErrQtyWhole",
  priceRequired: "ocErrPriceRequired",
  priceInvalid: "ocErrPriceInvalid",
};

/** Id del mensaje de error de una celda (para aria-describedby). */
export function issueId(key: number, col: "item" | "qty" | "price"): string {
  return `oc-${key}-${col}-err`;
}
