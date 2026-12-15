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

type Params = Omit<Anthropic.Messages.MessageCreateParamsNonStreaming, "model" | "thinking" | "output_config">;

/** `options` (opcional): opciones del SDK para ESTA petición (tope, reintentos,
 * señal). Sin ellas, la llamada al SDK queda exactamente como antes. */
export function sendMessage(client: Anthropic, usage: Usage, params: Params, options?: Anthropic.RequestOptions) {
  return withModel(client, usage, model => {
    const body = { ...params, ...limits(model, params.max_tokens, usage === "insights" ? "medium" : null) };
    return options ? client.messages.create(body, options) : client.messages.create(body);
  });
}

export function readDocument(client: Anthropic, params: Omit<Params, "max_tokens">,
  invoice?: { attempt: number; signal: AbortSignal }) {
  return withModel(client, "documents", model => {
    const body = { ...params, ...limits(model, invoice ? invoiceBudget(model, invoice.attempt) : 64_000) };
    const stream = invoice
      ? client.messages.stream(body, { signal: invoice.signal, timeout: 480_000, maxRetries: 0 })
      : client.messages.stream(body);
    return stream.finalMessage();
  });
}
