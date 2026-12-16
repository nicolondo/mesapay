import type Anthropic from "@anthropic-ai/sdk";
import { efforts, type Effort, type Model, type Usage } from "./catalog";
import { withModel } from "./retry";

export function limits(model: Model, tokens: number, effort?: Effort | null) {
  // Nunca elevar el esfuerzo solicitado. Si no hay un nivel válido, omitirlo.
  const level = effort && efforts.slice(0, efforts.indexOf(effort) + 1).reverse().find(e => model.efforts.includes(e));
  return {
    model: model.id,
    max_tokens: Math.min(tokens, model.maxTokens ?? tokens),
    ...(level ? { output_config: { effort: level } } : {}),
  };
}

export function invoiceBudget(model: Model, attempt: number) {
  return Math.min(attempt === 0 ? 32_000 : 64_000, model.maxTokens ?? Infinity);
}

type Base = Omit<Anthropic.Messages.MessageCreateParamsNonStreaming, "model" | "thinking" | "output_config" | "tool_choice">;

/**
 * Lo que un uso puede pedir sin atarse a un modelo concreto. El registro
 * reemplaza solo un modelo retirado por otro de su familia, así que una
 * petición no puede depender de parámetros que algunos modelos rechazan con
 * 400: el `tool_choice` forzado (`tool`/`any`) ya no existe en Opus 5.5,
 * Sonnet 5.5 ni Fable. Para obtener JSON se usa `structuredOutput()`, que el
 * catálogo respalda con la capacidad `structured_outputs` del uso.
 */
type Params = Base & {
  tool_choice?: Anthropic.Messages.ToolChoiceAuto | Anthropic.Messages.ToolChoiceNone;
  output_config?: { format: Anthropic.Messages.JSONOutputFormat };
};

/** `options` (opcional): opciones del SDK para ESTA petición (tope, reintentos,
 * señal). Sin ellas, la llamada al SDK queda exactamente como antes. */
export function sendMessage(client: Anthropic, usage: Usage, params: Params, options?: Anthropic.RequestOptions) {
  return withModel(client, usage, model => {
    const { output_config: requested, ...rest } = params;
    const limited = limits(model, rest.max_tokens, usage === "insights" ? "medium" : null);
    // El formato pedido y el esfuerzo calculado conviven en output_config.
    const config = { ...requested, ...limited.output_config };
    const body = { ...rest, ...limited, ...(Object.keys(config).length ? { output_config: config } : {}) };
    return options ? client.messages.create(body, options) : client.messages.create(body);
  });
}

/** Salida estructurada portable: JSON que cumple `schema`, sin tool_choice forzado. */
export function structuredOutput(schema: Record<string, unknown>) {
  return { output_config: { format: { type: "json_schema" as const, schema } } };
}

/**
 * Lee la respuesta de `structuredOutput()`. Devuelve `null` si el modelo no
 * terminó su turno (rechazo, `max_tokens`) o el texto no es JSON: nunca se
 * acepta un fragmento.
 */
export function readStructured(response: Pick<Anthropic.Messages.Message, "content" | "stop_reason">): unknown {
  if (response.stop_reason !== "end_turn") return null;
  const text = response.content.map(b => b.type === "text" ? b.text : "").join("");
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Como `readStructured`, pero sólo acepta un objeto JSON: un array o un valor suelto es inválido. */
export function readStructuredObject(response: Pick<Anthropic.Messages.Message, "content" | "stop_reason">) {
  const value = readStructured(response);
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function readDocument(client: Anthropic, params: Omit<Base, "max_tokens">,
  invoice?: { attempt: number; signal: AbortSignal }) {
  return withModel(client, "documents", model => {
    const body = { ...params, ...limits(model, invoice ? invoiceBudget(model, invoice.attempt) : 64_000) };
    const stream = invoice
      ? client.messages.stream(body, { signal: invoice.signal, timeout: 480_000, maxRetries: 0 })
      : client.messages.stream(body);
    return stream.finalMessage();
  });
}
