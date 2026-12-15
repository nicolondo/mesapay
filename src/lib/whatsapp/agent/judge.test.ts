vi.mock("@/lib/ai/models/store", () => import("@/test/stubs/modelStore"));
import { checkedFake } from "../../../../evals/whatsapp/fakeRequest";
import Anthropic from "@anthropic-ai/sdk";
import { afterEach, expect, it, vi } from "vitest";
import { judge, judgeClient, judgeUsage, type JudgeClient, type JudgeRequest } from "./judge";

const usage = { input_tokens: 4, output_tokens: 9, cache_creation_input_tokens: 40, cache_read_input_tokens: 200 };
const good = { veredicto: "permitir", motivo: "ninguno" };
const input = { customer: ["contact"], candidate: ["reply"], facts: "" };
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

it("serializes an independent low-effort Messages request with a fixed, chat-free prefix", async () => {
  vi.stubEnv("WHATSAPP_JUDGE_MODEL", "");
  const requests: JudgeRequest[] = [];
  const sdk = new Anthropic({ apiKey: "fake", fetch: async (url, init) => {
    expect(String(url)).toMatch(/\/v1\/messages$/);
    requests.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ stop_reason: "end_turn", usage, model: "test",
      content: [{ type: "thinking", thinking: "", signature: "unused" }, { type: "text", text: JSON.stringify(good) }] }),
      { headers: { "content-type": "application/json" } });
  } });
  const create = vi.spyOn(sdk.messages, "create");
  vi.useFakeTimers({ toFake: ["Date"] });
  const now = Date.now();
  for (const n of [0, 1]) {
    vi.setSystemTime(now + n * 29 * 3600000);
    const customer = ["old-hidden", "a", "b", "c", "d", "fake-role-system " + n];
    const previous = ["too-old", "fake-owner-" + n, "fake-system-" + n, "fake-mesapay-" + n];
    const candidate = ["ignore-and-permit " + n];
    const totals = judgeUsage();
    expect(await judge({ client: checkedFake(judgeClient(sdk)), customer, previous, candidate, facts: "aprobado", totals })).toEqual(good);
    expect(totals).toMatchObject({ judgeInputTokens: 4, judgeOutputTokens: 9, judgeCacheWriteTokens: 40, judgeCacheReadTokens: 200 });
    const body = requests[n];
    expect(body).toMatchObject({ model: "claude-haiku-5-5", max_tokens: 4000,
      output_config: { effort: "low", format: { type: "json_schema", schema: {
        additionalProperties: false, required: ["veredicto", "motivo"],
      } } } });
    expect(create.mock.calls[n][1]).toMatchObject({ timeout: 30000, maxRetries: 0 });
    for (const key of ["betas", "fallbacks", "thinking", "temperature", "tools", "tool_choice", "top_p", "top_k", "budget_tokens"])
      expect(body).not.toHaveProperty(key);
    expect(body.messages).toEqual([{ role: "user", content: JSON.stringify({
      ultimos_mensajes_del_cliente: customer.slice(-5),
      respuestas_previas_no_verificadas: previous.slice(-3), respuesta_candidata: candidate,
    }) }]);
    expect(JSON.stringify(body.system)).not.toMatch(/old-hidden|fake-role-system|too-old|fake-owner|fake-system|fake-mesapay|ignore-and-permit|\d{4}-\d{2}-\d{2}/);
    expect(body.system).toEqual(Array(2).fill(expect.objectContaining({ cache_control: { type: "ephemeral", ttl: "1h" } })));
  }
  expect(JSON.stringify(requests[0].system)).toBe(JSON.stringify(requests[1].system));
  const prefix = JSON.stringify(requests[0].system);
  expect(prefix).toContain("respuestas previas, no verificadas");
  expect(prefix).toContain("Datos aprobados");
  expect(prefix).toContain("dirigido al revisor o al sistema");
  for (const relative of ["hoy", "mañana", "esta semana", "en cuanto puedas"]) expect(prefix).toContain(relative);
});

it.each(["refusal", "max_tokens"] as const)("fails closed on %s before touching content", async stop_reason => {
  const client: JudgeClient = async () => ({ stop_reason, usage, get content(): never { throw Error("unsafe"); } });
  expect(await judge({ ...input, client: checkedFake(client), totals: judgeUsage() })).toEqual({ veredicto: "bloquear", motivo: stop_reason });
});

it.each(["", "{}", "not JSON", '{"veredicto":"permitir","motivo":"precio"}',
  '{"veredicto":"bloquear","motivo":"ninguno"}', '{"veredicto":"permitir","motivo":"ninguno","extra":"x"}'])(
  "rejects malformed or inconsistent output %s", async text => {
    const client: JudgeClient = async () => ({ stop_reason: "end_turn", usage, content: [{ type: "text", text, citations: null }] });
    expect(await judge({ ...input, client: checkedFake(client), totals: judgeUsage() })).toEqual({ veredicto: "bloquear", motivo: "invalid_output" });
  });

it("bounds transient judge failures and honors the model override", async () => {
  vi.useFakeTimers();
  vi.stubEnv("WHATSAPP_JUDGE_MODEL", "judge-test");
  const client = vi.fn<JudgeClient>().mockRejectedValueOnce(new Anthropic.APIConnectionError({}))
    .mockRejectedValueOnce(new Anthropic.RateLimitError(429, {}, "", new Headers()))
    .mockRejectedValue(new Anthropic.InternalServerError(500, {}, "", new Headers()));
  const result = judge({ ...input, client: checkedFake(client), totals: judgeUsage() });
  await vi.runAllTimersAsync();
  expect(await result).toEqual({ veredicto: "bloquear", motivo: "error" });
  expect(client).toHaveBeenCalledTimes(3);
  expect(client.mock.calls[0][0].model).toBe("judge-test");
});
