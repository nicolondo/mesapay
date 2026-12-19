// Decisión con IA sobre los insumos parecidos de una factura (servidor).
// Una llamada por factura, con salida estructurada y el modelo del registro
// central (uso `ingredientMatch`). Si la IA falla, tarda o no está
// configurada, NO se bloquea nada: la revisión sigue con el buscador
// determinista y la decisión de una persona.
import { readStructuredObject, sendMessage, structuredOutput } from "@/lib/ai/models/messages";
import { getClient } from "@/lib/anthropic";
import { env } from "@/lib/env";
import {
  buildIngredientMatchPrompt,
  INGREDIENT_MATCH_SCHEMA,
  INGREDIENT_MATCH_SYSTEM,
  limitAiLines,
  parseIngredientMatchDecisions,
  type AiLineDecision,
  type AiLineInput,
} from "./invoiceCandidateAiShared";

/** Quien revisa espera con la factura abierta: mejor fallar rápido. */
export const INGREDIENT_MATCH_AI_TIMEOUT_MS = 15_000;

export type IngredientMatchAiResult =
  | { ok: true; decisions: AiLineDecision[] }
  | { ok: false; error: "ai_unavailable" | "nothing_to_decide"; detail?: string };

export async function decideInvoiceCandidatesWithAi(args: {
  lines: AiLineInput[];
  locale?: string | null;
}): Promise<IngredientMatchAiResult> {
  const lines = limitAiLines(args.lines);
  if (lines.length === 0) return { ok: false, error: "nothing_to_decide" };
  if (!env.ANTHROPIC_API_KEY) return { ok: false, error: "ai_unavailable" };
  try {
    const response = await sendMessage(getClient(), "ingredientMatch", {
      // Holgura para el razonamiento de los Haiku recientes; se factura lo
      // escrito (~40 tokens por línea).
      max_tokens: 4096,
      system: INGREDIENT_MATCH_SYSTEM,
      ...structuredOutput(INGREDIENT_MATCH_SCHEMA as unknown as Record<string, unknown>),
      messages: [{ role: "user", content: buildIngredientMatchPrompt(lines, args.locale) }],
    }, { timeout: INGREDIENT_MATCH_AI_TIMEOUT_MS, maxRetries: 0 });
    if (response.stop_reason === "refusal") return { ok: false, error: "ai_unavailable", detail: "refusal" };
    const value = readStructuredObject(response);
    if (!value) return { ok: false, error: "ai_unavailable", detail: "no_structured_output" };
    return { ok: true, decisions: parseIngredientMatchDecisions(value, lines) };
  } catch (e) {
    console.error("[invoiceCandidateAi] fallo al decidir insumos parecidos", e instanceof Error ? e.message : e);
    return { ok: false, error: "ai_unavailable" };
  }
}
