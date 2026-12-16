import { preferredFor } from "@/lib/ai/models/catalog";
import { withModel } from "@/lib/ai/models/retry";
import { limits } from "@/lib/ai/models/messages";
import { escalationFor, judge, judgeCorrection, judgeUsage, type JudgeClient } from "./judge";
import { retry } from "./retry";
export { retry } from "./retry";
import { optOutConfirmation } from "./optOut";
import Anthropic from "@anthropic-ai/sdk";
import type { MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { setTimeout as wait } from "node:timers/promises";
import { requireAnthropicKey } from "@/lib/env";
import type { WaAgentSettings, WaFollowUpKind } from "@prisma/client";
import { systemBlocks, type Turn } from "./prompt";
import { tools, ToolSession } from "./tools";
import { checkReply, correction, format } from "./validate";

export const modelName = () => preferredFor("whatsapp");
// El SDK 0.98.1 transmite los dos campos aunque sus tipos aún no
// contemplan el respaldo y los mensajes de operador de Opus 5.5.
export type Request = Omit<MessageCreateParamsNonStreaming, "messages"> & {
  messages: Turn[]; fallbacks: "default";
};
type Response = Pick<Anthropic.Beta.BetaMessage, "stop_reason" | "model" | "content"> & {
  usage: Pick<Anthropic.Beta.BetaUsage, "input_tokens" | "output_tokens" | "cache_read_input_tokens" | "cache_creation_input_tokens">
    & { iterations?: { type: string }[] | null };
};
/**
 * `gate` (sólo contactos de venta) se ejecuta dentro del callback de cada
 * envío físico (withModel), ya resuelto el modelo e inmediatamente antes de
 * messages.create, también en el reenvío por 404. Si lanza, no se envía.
 */
export type SendGate = () => Promise<void>;
export type ClaudeClient = (request: Request, signal?: AbortSignal, gate?: SendGate) => Promise<Response>;

export function claudeClient(injected?: Anthropic): ClaudeClient {
  let client = injected;
  return async (request, signal, gate) => {
    client ??= new Anthropic({ apiKey: requireAnthropicKey(), logLevel: "off" });
    const sdk = client;
    return withModel(sdk, "whatsapp", async model => {
      await gate?.();
      const params = limits(model, request.max_tokens, request.output_config?.effort);
      const body = {
        ...request, ...params,
        output_config: { format: request.output_config?.format, ...params.output_config },
      };
      return sdk.beta.messages.create(body as MessageCreateParamsNonStreaming, {
        signal, maxRetries: 0, timeout: 90_000,
      });
    });
  };
}

export function usage() {
  return { ...judgeUsage(), inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0,
    regenerations: 0, fallbackUsed: false, servedModel: null as string | null };
}

export async function respond(args: {
  client: ClaudeClient; model: string; effort: WaAgentSettings["effort"]; facts: string;
  messages: Turn[]; session: ToolSession | null; judge: JudgeClient; customer: string[]; previous: string[];
  totals: ReturnType<typeof usage>; signal?: AbortSignal; active: () => Promise<boolean>;
  /** Contacto de venta programado (sólo seguimientos, sin herramientas). */
  proactive?: WaFollowUpKind;
  /** Autorización y cupo de cada envío físico, al agente y al juez. */
  gate?: SendGate;
}) {
  const { client, model, effort, facts, session, totals, signal } = args;
  // Un seguimiento no recibe herramientas ni puede modificar el CRM.
  const followUp = session === null;
  const base = {
    model, max_tokens: 16_000, system: systemBlocks(facts),
    ...(followUp ? {} : { tools, tool_choice: { type: "auto" as const } }),
    output_config: { effort, format }, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
  } satisfies Omit<Request, "messages">;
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
      return client({ ...base, messages }, signal, args.gate);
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
      const reply = checkReply(value, facts, followUp && args.proactive ? "sales" : followUp);
      let instruction: string;
      let code: "pricing" | "other";
      if (reply.messages) {
        // El juez ve exactamente lo que podría recibir el cliente. Al
        // escalar se permite un solo aviso, sin el resto del borrador.
        const candidate = session?.escalation ? reply.messages.slice(0, 1) : reply.messages;
        const decision = await judge({ client: args.judge, gate: args.gate, customer: args.customer, previous: args.previous, candidate,
          facts, followUp, ...(args.proactive ? { sales: true } : {}), totals, signal, active: args.active });
        if (decision.veredicto === "permitir") return { messages: candidate };
        instruction = judgeCorrection(decision.motivo);
        code = escalationFor(decision.motivo);
      } else {
        totals.validationTrace.push({ layer: "deterministic", verdict: "bloquear", reason: reply.rule });
        instruction = correction(reply.rule);
        code = reply.rule === "pricing" ? "pricing" : "other";
      }
      if (regenerate) return { code };
      // Nunca reenviar el borrador rechazado ni editar los bloques firmados.
      const last = messages.at(-1);
      messages = last?.role === "system"
        ? [...messages.slice(0, -1), { role: "system", content: last.content + "\n" + instruction }]
        : [...messages, { role: "system", content: instruction }];
      regenerate = true;
      continue;
    }
    if (!session || regenerate || toolRounds >= 4) break;
    toolRounds++;
    const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
    for (const block of res.content) {
      if (block.type !== "tool_use") continue;
      if (session.calls.length >= 12) return { code: "other" as const };
      results.push({ type: "tool_result", tool_use_id: block.id, ...session.execute(block.name, block.input) });
    }
    if (session.optedOut) {
      const text = optOutConfirmation(args.customer.at(-1) ?? "", !!session.escalation);
      return { messages: checkReply({ mensajes: [text] }, facts).messages };
    }
    if (!results.length) break;
    // Incluir el turno íntegro sin editar bloques firmados ni el prefijo.
    messages = [...messages, { role: "assistant", content: res.content }, { role: "user", content: results }];
  }
  return { code: "other" as const };
}
