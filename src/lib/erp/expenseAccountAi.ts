// «Sugerir con IA» de la cuenta del gasto — partes PURAS, seguras para el
// cliente (sin SDK ni base de datos). La llamada al modelo vive en
// `chartAi.ts` (`chooseExpenseAccountWithAi`).

export type ExpenseAccountAiError =
  /** Sin API key, servicio caído o respuesta ilegible. */
  | "ai_unavailable"
  /** Sin descripción ni categoría con qué decidir. */
  | "insufficient_data"
  /** El plan no tiene cuentas de gasto/costo imputables. */
  | "empty_chart"
  /** La IA no encontró una cuenta adecuada (o propuso una que no vale). */
  | "no_match";

export type ExpenseAccountAiInput = {
  description?: string | null;
  category?: string | null;
  supplierName?: string | null;
  documentType?: string | null;
};

/** ¿Hay con qué decidir? Una descripción o una categoría con 3+ letras o cifras. */
export function hasEnoughExpenseData(input: ExpenseAccountAiInput): boolean {
  const len = (s?: string | null) => (s ?? "").replace(/[^\p{L}\p{N}]/gu, "").length;
  return len(input.description) >= 3 || len(input.category) >= 3;
}

/** Clave de traducción (namespace `opErp`) del error que muestra el formulario. */
export function expenseAccountAiErrorKey(error: string | null | undefined): string {
  switch (error) {
    case "insufficient_data":
      return "expenseAccountAiNeedsData";
    case "no_match":
    case "empty_chart":
      return "expenseAccountAiNoMatch";
    default:
      return "expenseAccountAiUnavailable";
  }
}
