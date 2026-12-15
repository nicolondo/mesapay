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
    case "rate_limited":
      return "expenseAccountAiRateLimited";
    default:
      return "expenseAccountAiUnavailable";
  }
}

/* ───────────── Cliente: petición con tope y cancelación ───────────── */

/**
 * Lo que espera el formulario: algo más que el tope del servidor
 * (`EXPENSE_AI_TIMEOUT_MS` = 15 s), para que normalmente conteste el
 * servidor con su error y no el corte del navegador.
 */
export const EXPENSE_AI_CLIENT_TIMEOUT_MS = 25_000;

export type ExpenseAccountSuggestionBody = {
  description: string | null;
  category: string | null;
  supplierId: string | null;
  documentType: string;
  locale: string;
};

export type ExpenseAccountSuggestionOutcome =
  | { kind: "choice"; code: string; reason: string | null }
  | { kind: "error"; error: string }
  /** La canceló el formulario (cerró, guardó, eligió a mano): no se muestra nada. */
  | { kind: "aborted" };

/**
 * POST a /api/operator/expenses/account-suggest con tope de tiempo y la
 * señal del formulario. Nunca lanza: devuelve la cuenta, el código de error
 * (agotar el tiempo o perder la red es `ai_unavailable`) o «cancelada».
 */
export async function requestExpenseAccountSuggestion(
  body: ExpenseAccountSuggestionBody,
  opts: { signal: AbortSignal; timeoutMs?: number; fetchImpl?: typeof fetch },
): Promise<ExpenseAccountSuggestionOutcome> {
  if (opts.signal.aborted) return { kind: "aborted" };
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  opts.signal.addEventListener("abort", onAbort);
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? EXPENSE_AI_CLIENT_TIMEOUT_MS);
  try {
    const r = await (opts.fetchImpl ?? fetch)("/api/operator/expenses/account-suggest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const j = (await r.json().catch(() => null)) as
      | { choice?: { code?: unknown; reason?: unknown }; error?: unknown }
      | null;
    if (opts.signal.aborted) return { kind: "aborted" };
    if (r.ok && j?.choice && typeof j.choice.code === "string") {
      return {
        kind: "choice",
        code: j.choice.code,
        reason: typeof j.choice.reason === "string" && j.choice.reason ? j.choice.reason : null,
      };
    }
    if (r.ok) return { kind: "error", error: "no_match" };
    return { kind: "error", error: typeof j?.error === "string" ? j.error : "ai_unavailable" };
  } catch {
    return opts.signal.aborted ? { kind: "aborted" } : { kind: "error", error: "ai_unavailable" };
  } finally {
    clearTimeout(timer);
    opts.signal.removeEventListener("abort", onAbort);
  }
}

/** Datos del formulario de los que depende la sugerencia. */
export type ExpenseAccountSuggestionInputs = {
  accountCode: string;
  description: string;
  category: string;
  supplierId: string;
  documentType: string;
};

/**
 * ¿La respuesta todavía corresponde al formulario? Solo si la cuenta y los
 * datos enviados siguen iguales desde que se pidió. Si el operador eligió
 * otra cuenta o cambió la descripción, la categoría, el proveedor o el tipo
 * de documento mientras la IA respondía, la sugerencia NO se aplica.
 */
export function suggestionStillApplies(
  asked: ExpenseAccountSuggestionInputs,
  now: ExpenseAccountSuggestionInputs,
): boolean {
  return (
    asked.accountCode === now.accountCode &&
    asked.description.trim() === now.description.trim() &&
    asked.category.trim() === now.category.trim() &&
    asked.supplierId === now.supplierId &&
    asked.documentType === now.documentType
  );
}
