import { optOutConfirmation } from "./optOut";
import Anthropic from "@anthropic-ai/sdk";
import type { MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { setTimeout as wait } from "node:timers/promises";
import { requireAnthropicKey } from "@/lib/env";
import type { WaAgentSettings } from "@prisma/client";
import { systemBlocks, type Turn } from "./prompt";
import { tools, ToolSession } from "./tools";
import { checkReply, correction, format } from "./validate";

export const modelName = () => process.env.WHATSAPP_AGENT_MODEL?.trim() || "claude-opus-5-5";
// El SDK 0.98.1 transmite los dos campos aunque sus tipos aún no
// contemplan el respaldo y los mensajes de operador de Opus 5.5.
export type Request = Omit<MessageCreateParamsNonStreaming, "messages"> & {
  messages: Turn[]; fallbacks: "default";
};
type Response = Pick<Anthropic.Beta.BetaMessage, "stop_reason" | "model" | "content"> & {
  usage: Pick<Anthropic.Beta.BetaUsage, "input_tokens" | "output_tokens" | "cache_read_input_tokens" | "cache_creation_input_tokens">
    & { iterations?: { type: string }[] | null };
};
export type ClaudeClient = (request: Request, signal?: AbortSignal) => Promise<Response>;

export function claudeClient(injected?: Anthropic): ClaudeClient {
  let client = injected;
  return async (request, signal) => {
    client ??= new Anthropic({ apiKey: requireAnthropicKey(), logLevel: "off" });
    return client.beta.messages.create(request as MessageCreateParamsNonStreaming, { signal, maxRetries: 0, timeout: 90_000 });
  };
}

export async function retry<T>(send: () => Promise<T>, signal?: AbortSignal,
  delay: (ms: number) => Promise<void> = ms => wait(ms, undefined, { signal })) {
  for (let attempt = 0; ; attempt++) {
    try { return await send(); }
    catch (error) {
      if (signal?.aborted || attempt >= 2) throw error;
      if (error instanceof Anthropic.APIError && error.headers?.get("x-should-retry") === "false") throw error;
      let ms = 500 * 2 ** attempt;
      if (error instanceof Anthropic.RateLimitError) {
        const detail = error.error as { error?: { details?: { error_code?: string } } };
        if (detail?.error?.details?.error_code === "enforced_spend_limit_reached") throw error;
        const seconds = Number(error.headers?.get("retry-after"));
        if (seconds > 10) throw error;
        if (seconds > 0) ms = Math.max(ms, seconds * 1000);
      } else if (error instanceof Anthropic.InternalServerError || error instanceof Anthropic.APIConnectionError) {
        ms += Math.floor(Math.random() * 300);
      } else throw error;
      await delay(ms);
    }
  }
}

export function usage() {
  return { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0,
    regenerations: 0, fallbackUsed: false, servedModel: null as string | null };
}

export async function respond(args: {
  client: ClaudeClient; model: string; effort: WaAgentSettings["effort"]; facts: string;
  messages: Turn[]; session: ToolSession;
  totals: ReturnType<typeof usage>; signal?: AbortSignal; active: () => Promise<boolean>;
}) {
  const { client, model, effort, facts, session, totals, signal } = args;
  const base = {
    model, max_tokens: 16_000, system: systemBlocks(facts), tools, tool_choice: { type: "auto" },
    output_config: { effort, format }, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
  } satisfies Omit<Request, "messages">;
  // Conservar sólo los turnos textuales del cliente, nunca resultados de
  // herramientas, instrucciones del operador ni mensajes propios.
  const customer = args.messages.flatMap(m => m.role === "user" && typeof m.content === "string" ? [m.content] : []);
  let messages = args.messages;
  let toolRounds = 0;
  let regenerate = false;
  let pauses = 0;
  // Hasta cuatro rondas de herramientas y una sola corrección de formato
  // o contenido, incluso si la primera respuesta llegó tras la cuarta ronda.
  for (;;) {
    const res = await retry(async () => {
      if (signal?.aborted || !await args.active()) throw new Error("WA_CANCELLED");
      if (regenerate) totals.regenerations = 1;
      return client({ ...base, messages }, signal);
    }, signal);
    const { stop_reason: reason, usage: u } = res;
    totals.inputTokens += u.input_tokens;
    totals.outputTokens += u.output_tokens;
    totals.cacheWriteTokens += u.cache_creation_input_tokens ?? 0;
    totals.cacheReadTokens += u.cache_read_input_tokens ?? 0;
    totals.servedModel = res.model;
    totals.fallbackUsed ||= !!u.iterations?.some(it => it.type === "fallback_message");
    if (reason === "refusal" || reason === "max_tokens") return { code: "other" as const };
    if (reason === "pause_turn") {
      // Sin herramientas de servidor no hay bloques parciales que continuar.
      // Repetir la misma petición una vez y luego reprogramar el turno.
      if (++pauses > 1) throw new Error("WA_RETRY_PAUSED_TURN");
      await wait(500, undefined, { signal });
      continue;
    }
    if (reason !== "end_turn" && reason !== "tool_use") throw new Error("WA_UNEXPECTED_STOP");
    totals.fallbackUsed ||= res.content.some(b => String(b.type) === "fallback");
    if (reason === "end_turn") {
      const text = res.content.map(b => b.type === "text" ? b.text : "").join("");
      let value: unknown;
      try { value = JSON.parse(text); } catch { value = null; }
      const reply = checkReply(value, facts, customer);
      if (reply.messages) return { messages: reply.messages };
      if (regenerate) return { code: reply.rule === "pricing" ? "pricing" as const : "other" as const };
      // Repetir desde el último turno de usuario. Nunca reenviar el borrador
      // rechazado ni editar el historial de razonamiento y herramientas.
      const instruction = correction(reply.rule);
      const last = messages.at(-1);
      messages = last?.role === "system"
        ? [...messages.slice(0, -1), { role: "system", content: last.content + "\n" + instruction }]
        : [...messages, { role: "system", content: instruction }];
      regenerate = true;
      continue;
    }
    if (regenerate || toolRounds >= 4) break;
    toolRounds++;
    const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
    for (const block of res.content) {
      if (block.type !== "tool_use") continue;
      if (session.calls.length >= 12) return { code: "other" as const };
      results.push({ type: "tool_result", tool_use_id: block.id, ...session.execute(block.name, block.input) });
    }
    if (session.optedOut) {
      const text = optOutConfirmation(customer.at(-1) ?? "", !!session.escalation);
      return { messages: checkReply({ mensajes: [text] }, facts, customer).messages };
    }
    if (!results.length) break;
    // Incluir el turno íntegro sin editar bloques firmados ni el prefijo.
    messages = [...messages, { role: "assistant", content: res.content }, { role: "user", content: results }];
  }
  return { code: "other" as const };
}
