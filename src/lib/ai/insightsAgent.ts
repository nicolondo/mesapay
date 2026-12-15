import { sendMessage } from "./models/messages";
import type Anthropic from "@anthropic-ai/sdk";
import type { ToolContext } from "./tools/types";

export type AgentMessage = Anthropic.Messages.MessageParam;
export type AgentResult = {
  text: string;
  toolCalls: { name: string; input: unknown }[];
};

const EXHAUSTED_ANALYSIS_MSG =
  "No pude completar el análisis. Probá una pregunta más específica.";

function extractResponseText(res: Anthropic.Messages.Message): string {
  return (res.content ?? [])
    .filter((b): b is Anthropic.Messages.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function textFromAssistantTurn(
  res: Anthropic.Messages.Message,
  options: { noTextFallback: string; exhaustedFallback: string },
): string {
  const text = extractResponseText(res);
  if (text) return text;
  if (res.stop_reason === "max_tokens" || res.stop_reason === "refusal") {
    return options.exhaustedFallback;
  }
  return options.noTextFallback;
}

export async function runInsightsAgent(args: {
  client: Anthropic;
  system: string;
  messages: AgentMessage[];
  ctx: ToolContext;
  executeTool: (name: string, input: unknown, ctx: ToolContext) => Promise<unknown>;
  tools?: Anthropic.Tool[];
  maxIterations?: number;
}): Promise<AgentResult> {
  const { client, system, ctx, executeTool } = args;
  const messages: AgentMessage[] = [...args.messages];
  const toolCalls: { name: string; input: unknown }[] = [];
  const maxIterations = args.maxIterations ?? 8;

  for (let i = 0; i < maxIterations; i++) {
    const res = await sendMessage(client, "insights", {
      system, tools: args.tools, messages, max_tokens: 8000,
    });
    const toolUses = (res.content ?? []).filter(
      (b): b is Anthropic.Messages.ToolUseBlock => b.type === "tool_use",
    );
    if (res.stop_reason !== "tool_use" || toolUses.length === 0) {
      const text = textFromAssistantTurn(res, {
        noTextFallback: "(sin respuesta)",
        exhaustedFallback: EXHAUSTED_ANALYSIS_MSG,
      });
      return { text, toolCalls };
    }
    // Ejecutar todas las tools pedidas y devolver los resultados.
    messages.push({ role: "assistant", content: res.content });
    const results: Anthropic.Messages.ToolResultBlockParam[] = [];
    for (const tu of toolUses) {
      toolCalls.push({ name: tu.name, input: tu.input });
      const out = await executeTool(tu.name, tu.input, ctx);
      results.push({ type: "tool_result", tool_use_id: tu.id, content: JSON.stringify(out) });
    }
    messages.push({ role: "user", content: results });
  }
  // Agotó el presupuesto de tool-calls: pedimos una respuesta final SIN tools
  // para que el modelo redacte con lo que ya obtuvo, en vez de un dead-end.
  const finalRes = await sendMessage(client, "insights", { system, messages, max_tokens: 8000 });
  const finalText = textFromAssistantTurn(finalRes, {
    noTextFallback: EXHAUSTED_ANALYSIS_MSG,
    exhaustedFallback: EXHAUSTED_ANALYSIS_MSG,
  });
  return {
    text: finalText,
    toolCalls,
  };
}
