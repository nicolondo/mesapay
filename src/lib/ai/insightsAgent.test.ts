import type Anthropic from "@anthropic-ai/sdk";
import type { ToolContext } from "./tools/types";
import { describe, it, expect, vi, afterEach } from "vitest";
import { runInsightsAgent } from "./insightsAgent";

const DEFAULT_INSIGHTS_MODEL = "claude-sonnet-5-5";
const EXHAUSTED_MSG = "No pude completar el análisis. Probá una pregunta más específica.";

function fakeClient(responses: unknown[]) {
  let i = 0;
  return {
    messages: {
      create: vi.fn(async (_input: Anthropic.Messages.MessageCreateParams) => {
        return responses[i++] as Anthropic.Messages.Message;
      }),
    },
  };
}

const ctx = {
  scope: { kind: "restaurant", restaurantId: "r1" },
  timezone: "America/Bogota",
} satisfies ToolContext;

function expectInsightsApiParams(
  call: Anthropic.Messages.MessageCreateParams,
  model: string,
  opts?: { withTools?: boolean },
) {
  expect(call.max_tokens).toBe(8000);
  expect(call.thinking).toBeUndefined();
  expect(call.tool_choice).toBeUndefined();
  expect(call.temperature).toBeUndefined();
  expect(call.top_p).toBeUndefined();
  expect(call.top_k).toBeUndefined();
  const isLegacy45 =
    model.startsWith("claude-haiku-4-5") || model.startsWith("claude-sonnet-4-5");
  if (isLegacy45) {
    expect(call.output_config).toBeUndefined();
  } else {
    expect(call.output_config).toEqual({ effort: "medium" });
  }
  if (opts?.withTools) {
    expect(call.tools).toBeDefined();
  }
}

describe("runInsightsAgent", () => {
  it("ejecuta tool y devuelve el texto final", async () => {
    const client = fakeClient([
      {
        stop_reason: "tool_use",
        content: [
          {
            type: "tool_use",
            id: "t1",
            name: "top_dishes",
            input: { range: { preset: "30d" }, by: "qty", limit: 5 },
          },
        ],
      },
      { stop_reason: "end_turn", content: [{ type: "text", text: "Tu plato top es Taco." }] },
    ]);
    const exec = vi.fn(async () => ({ dishes: [{ name: "Taco", qty: 9 }] }));
    const out = await runInsightsAgent({
      client: client as unknown as Anthropic,
      model: DEFAULT_INSIGHTS_MODEL,
      system: "sys",
      messages: [{ role: "user", content: "top?" }],
      ctx,
      executeTool: exec,
      maxIterations: 6,
    });
    expect(exec).toHaveBeenCalledWith("top_dishes", expect.any(Object), ctx);
    expect(out.text).toContain("Taco");
    expect(out.toolCalls.map((c) => c.name)).toEqual(["top_dishes"]);
    for (const call of client.messages.create.mock.calls) {
      expectInsightsApiParams(call[0], DEFAULT_INSIGHTS_MODEL);
    }
  });

  it("al agotar maxIterations hace una llamada final SIN tools y devuelve su texto", async () => {
    const toolMsg = {
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "t", name: "top_dishes", input: {} }],
    };
    const finalMsg = {
      stop_reason: "end_turn",
      content: [{ type: "text", text: "Con lo disponible, tu mejor categoría es Pizzas." }],
    };
    const client = fakeClient([toolMsg, toolMsg, finalMsg]);
    const out = await runInsightsAgent({
      client: client as unknown as Anthropic,
      model: DEFAULT_INSIGHTS_MODEL,
      system: "s",
      messages: [{ role: "user", content: "x" }],
      ctx,
      executeTool: vi.fn(async () => ({})),
      tools: [{ name: "top_dishes", description: "d", input_schema: { type: "object" } }],
      maxIterations: 2,
    });
    expect(client.messages.create).toHaveBeenCalledTimes(3);
    expect(client.messages.create.mock.calls[0][0].tools).toBeDefined();
    expect(client.messages.create.mock.calls[2][0].tools).toBeUndefined();
    expect(out.text).toContain("Pizzas");
    expectInsightsApiParams(client.messages.create.mock.calls[0][0], DEFAULT_INSIGHTS_MODEL, {
      withTools: true,
    });
    expectInsightsApiParams(client.messages.create.mock.calls[2][0], DEFAULT_INSIGHTS_MODEL);
  });

  it("no envía output_config con claude-haiku-4-5", async () => {
    const client = fakeClient([
      { stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] },
    ]);
    await runInsightsAgent({
      client: client as unknown as Anthropic,
      model: "claude-haiku-4-5-20251001",
      system: "s",
      messages: [{ role: "user", content: "?" }],
      ctx,
      executeTool: vi.fn(),
    });
    expectInsightsApiParams(client.messages.create.mock.calls[0][0], "claude-haiku-4-5-20251001");
  });

  it("repropaga el contenido del asistente íntegro (thinking + tool_use) en la siguiente llamada", async () => {
    const thinkingBlock = { type: "thinking" as const, thinking: "" };
    const toolBlock = {
      type: "tool_use" as const,
      id: "t1",
      name: "top_dishes",
      input: {},
    };
    const assistantContent = [thinkingBlock, toolBlock];
    const client = fakeClient([
      { stop_reason: "tool_use", content: assistantContent },
      { stop_reason: "end_turn", content: [{ type: "text", text: "Listo." }] },
    ]);
    await runInsightsAgent({
      client: client as unknown as Anthropic,
      model: DEFAULT_INSIGHTS_MODEL,
      system: "s",
      messages: [{ role: "user", content: "?" }],
      ctx,
      executeTool: vi.fn(async () => ({})),
      tools: [{ name: "top_dishes", description: "d", input_schema: { type: "object" } }],
    });
    expect(client.messages.create).toHaveBeenCalledTimes(2);
    const secondCallMessages = client.messages.create.mock.calls[1][0].messages;
    const assistantTurn = secondCallMessages?.find((m) => m.role === "assistant");
    expect(assistantTurn?.content).toBe(assistantContent);
    expect(assistantTurn?.content).toEqual([thinkingBlock, toolBlock]);
  });

  it("con thinking + text devuelve solo el texto", async () => {
    const client = fakeClient([
      {
        stop_reason: "end_turn",
        content: [
          { type: "thinking", thinking: "razonamiento interno" },
          { type: "text", text: "Respuesta visible." },
        ],
      },
    ]);
    const out = await runInsightsAgent({
      client: client as unknown as Anthropic,
      model: DEFAULT_INSIGHTS_MODEL,
      system: "s",
      messages: [{ role: "user", content: "?" }],
      ctx,
      executeTool: vi.fn(),
    });
    expect(out.text).toBe("Respuesta visible.");
  });

  it("stop_reason max_tokens sin texto devuelve mensaje de reserva", async () => {
    const client = fakeClient([
      { stop_reason: "max_tokens", content: [{ type: "thinking", thinking: "" }] },
    ]);
    const out = await runInsightsAgent({
      client: client as unknown as Anthropic,
      model: DEFAULT_INSIGHTS_MODEL,
      system: "s",
      messages: [{ role: "user", content: "?" }],
      ctx,
      executeTool: vi.fn(),
    });
    expect(out.text).toBe(EXHAUSTED_MSG);
  });

  it("stop_reason refusal sin texto devuelve mensaje de reserva", async () => {
    const client = fakeClient([{ stop_reason: "refusal", content: [] }]);
    const out = await runInsightsAgent({
      client: client as unknown as Anthropic,
      model: DEFAULT_INSIGHTS_MODEL,
      system: "s",
      messages: [{ role: "user", content: "?" }],
      ctx,
      executeTool: vi.fn(),
    });
    expect(out.text).toBe(EXHAUSTED_MSG);
  });

  it("stop_reason max_tokens con texto parcial devuelve ese texto", async () => {
    const partial = "Análisis parcial cortado…";
    const client = fakeClient([
      {
        stop_reason: "max_tokens",
        content: [
          { type: "thinking", thinking: "" },
          { type: "text", text: partial },
        ],
      },
    ]);
    const out = await runInsightsAgent({
      client: client as unknown as Anthropic,
      model: DEFAULT_INSIGHTS_MODEL,
      system: "s",
      messages: [{ role: "user", content: "?" }],
      ctx,
      executeTool: vi.fn(),
    });
    expect(out.text).toBe(partial);
  });
});

describe("INSIGHTS_MODEL", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("por defecto es claude-sonnet-5-5 sin ANTHROPIC_INSIGHTS_MODEL", async () => {
    vi.unstubAllEnvs();
    vi.resetModules();
    const { INSIGHTS_MODEL } = await import("@/lib/anthropic");
    expect(INSIGHTS_MODEL).toBe("claude-sonnet-5-5");
  });

  it("respeta ANTHROPIC_INSIGHTS_MODEL cuando está definida", async () => {
    vi.stubEnv("ANTHROPIC_INSIGHTS_MODEL", "claude-haiku-4-5-20251001");
    vi.resetModules();
    const { INSIGHTS_MODEL } = await import("@/lib/anthropic");
    expect(INSIGHTS_MODEL).toBe("claude-haiku-4-5-20251001");
  });
});