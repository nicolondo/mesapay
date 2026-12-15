import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it, vi } from "vitest";
import { claudeClient, respond, retry, usage } from "./client";
import { nextOpening } from "./schedule";
import { ToolSession, tools } from "./tools";
import { validateReply } from "./validate";

describe("response gate", () => {
  it.each([
    ["$48.000", "pricing"], ["COP 20000", "pricing"], ["30 mil pesos", "pricing"], ["17 %", "pricing"],
    ["Listo en 2 días", "pricing"], ["in 24 hours", "pricing"], ["**hola**", "other"], ["- hola", "other"],
    ["https://mesapay.co.evil.example", "other"], ["evil.net", "other"], ["https://mesapay.co@evil.test", "other"],
    ["x".repeat(351), "other"], ["Qué? Quién?", "other"],
  ])("blocks %s", (message, code) => expect(validateReply({ mensajes: [message] })).toEqual({ code }));
  it("rejects four bubbles and accepts literal facts and first-party links", () => {
    expect(validateReply({ mensajes: ["a", "b", "c", "d"] })).toEqual({ code: "other" });
    const mensajes = ["La propina sugerida es del 10 %.", "https://mesapay.co/presentacion", "En 17 minutos"];
    expect(validateReply({ mensajes }, "En 17 minutos")).toEqual({ messages: mensajes });
  });
  it("matches only whole amounts with their literal unit", () => {
    expect(validateReply({ mensajes: ["$5"] }, "$5000")).toEqual({ code: "pricing" });
    expect(validateReply({ mensajes: ["0 %"] })).toEqual({ code: "pricing" });
    expect(validateReply({ mensajes: ["30 segundos"] })).toEqual({ code: "pricing" });
    expect(validateReply({ mensajes: ["30 días."] })).toEqual({ messages: ["30 días."] });
  });
  it("moves an out-of-hours turn to the next local opening", () => {
    const now = new Date();
    now.setUTCHours(4, 15, 20, 0);
    const open = nextOpening(now, null);
    expect(open.getUTCHours()).toBe(12);
    expect(open.getUTCMinutes()).toBe(0);
    expect(nextOpening(open, null)).toEqual(open);
    expect(nextOpening(now, { start: "20:00", end: "06:00" })).toEqual(now);
  });
});

const scope = { name: "Test", role: null, email: null,
  lead: { name: "Example", businessType: null, city: null, countryCode: "CO", stage: "nuevo" as const, unitsCount: null } };

it("sends beta fallbacks, format and strict tools together through the installed SDK with identical cached prefixes", async () => {
  const bodies: Record<string, unknown>[] = [];
  const sdk = new Anthropic({ apiKey: "fake", fetch: async (_url, init) => {
    expect(new Headers(init?.headers).get("anthropic-beta")).toContain("server-side-fallback-2026-07-01");
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({
      model: "backup", stop_reason: "end_turn", content: [{ type: "text", text: '{"mensajes":["Hola"]}' }],
      usage: { input_tokens: 8, output_tokens: 14, cache_read_input_tokens: 1321, cache_creation_input_tokens: 8,
        iterations: [{ type: "fallback_message" }] },
    }), { headers: { "content-type": "application/json" } });
  } });
  const create = vi.spyOn(sdk.beta.messages, "create");
  for (const text of ["cliente A", "cliente B"]) {
    const totals = usage();
    await respond({ client: claudeClient(sdk), model: "claude-opus-5-5", effort: "medium", facts: "",
      messages: [{ role: "user", content: text }], session: new ToolSession(scope), totals, active: async () => true });
    expect(totals).toMatchObject({ servedModel: "backup", fallbackUsed: true, cacheReadTokens: 1321, cacheWriteTokens: 8 });
  }
  expect(create.mock.calls[0]?.[1]).toMatchObject({ timeout: 90_000, maxRetries: 0 });
  expect(bodies[0].max_tokens).toBe(16_000);
  const prefixes = bodies.map(b => JSON.stringify([b.tools, b.system]));
  expect(prefixes[0]).toBe(prefixes[1]);
  expect(prefixes[0]).not.toContain("cliente A");
  expect(bodies[0]).toMatchObject({ fallbacks: "default", tool_choice: { type: "auto" },
    output_config: { format: { type: "json_schema" }, effort: "medium" } });
  for (const k of ["thinking", "temperature", "top_p", "top_k"]) expect(bodies[0]).not.toHaveProperty(k);
  for (const t of tools) expect(t).toMatchObject({ strict: true, input_schema: { additionalProperties: false, required: expect.any(Array) } });
});

it("uses typed errors, limits retries and avoids retrying an invalid request", async () => {
  const send = vi.fn().mockRejectedValueOnce(new Anthropic.RateLimitError(429, {}, "", new Headers()))
    .mockRejectedValueOnce(new Anthropic.InternalServerError(529, {}, "", new Headers())).mockResolvedValueOnce("ok");
  const delay = vi.fn(async () => {});
  expect(await retry(send, undefined, delay)).toBe("ok");
  expect(delay).toHaveBeenCalledTimes(2);
  const bad = vi.fn().mockRejectedValue(new Anthropic.BadRequestError(400, {}, "", new Headers()));
  await expect(retry(bad, undefined, delay)).rejects.toThrow();
  expect(bad).toHaveBeenCalledOnce();
});

it("finds a public help article without embedding the whole help centre", () => {
  const result = new ToolSession(scope).execute("buscar_en_ayuda", { consulta: "cerrar caja" });
  expect(result.is_error).toBe(false);
  expect(JSON.parse(result.content).length).toBeGreaterThan(0);
});

it("retries connection failures including timeouts and respects server vetoes", async () => {
  const delay = vi.fn(async () => {});
  const send = vi.fn().mockRejectedValueOnce(new Anthropic.APIConnectionError({}))
    .mockRejectedValueOnce(new Anthropic.APIConnectionTimeoutError({})).mockResolvedValueOnce("ok");
  expect(await retry(send, undefined, delay)).toBe("ok");
  expect(delay).toHaveBeenCalledTimes(2);
  const refused = vi.fn().mockRejectedValue(new Anthropic.InternalServerError(503, {}, "",
    new Headers({ "x-should-retry": "false" })));
  await expect(retry(refused, undefined, delay)).rejects.toThrow();
  expect(refused).toHaveBeenCalledOnce();
});

describe("numeric evidence", () => {
  it.each(["30 días", "30 dias", "30 days", "30-day free trial", "30 dias de teste", "30-minute demo",
    "a 30‑minute demo", "30 minutos", "30 min", "30 minutos de demonstração"])("recognizes %s", text => {
    expect(validateReply({ mensajes: [text] })).toEqual({ messages: [text] });
  });
  it.each(["31-day free trial", "30 weeks", "30 horas", "30 meses", "4-day trial", "24-hour reply", "2 anos"])(
    "rejects unapproved time %s", text => expect(validateReply({ mensajes: [text] })).toEqual({ code: "pricing" }));
  it("normalizes durations but never converts a currency or discount", () => {
    const evidence = ["Today we pay 200 mil, 4 % on cards and $5.000 elsewhere. We opened 2 years ago."];
    const messages = ["Con sus 3 sedes y 40 mesas."];
    evidence.push("Tenemos 3 sedes y 40 mesas");
    expect(validateReply({ mensajes: messages }, "", evidence)).toEqual({ messages });
    for (const text of ["$5", "$5 mil", "5 %", "200 millones", "2 horas", "5000 pesos", "4%", "4 %", "200 mil", "$5.000", "2 años"]) {
      expect(validateReply({ mensajes: [text] }, "", evidence)).toEqual({ code: "pricing" });
    }
  });
});

describe("commercial commitments", () => {
  it.each(["Te cuesta quinientos mil pesos al mes", "Es gratis para siempre", "Cero comisiones, te lo garantizo",
    "La mitad de precio si firmas hoy", "Lo tienes listo mañana mismo", "En quince días está funcionando",
    "Cuesta ٥٠٠٠٠ pesos", "Precio: 2x1 este mes", "Sin costo", "oferta especial", "tienes descuento",
    "promoción por hoy", "hoy mismo", "free forever", "half price", "one hundred dollars",
    "ready today", "zero fees", "grátis para sempre", "meio preço", "quinhentos reais", "amanhã mesmo",
    "en dos semanas", "in one week", "em uma semana", "mil pesos", "de graça", "５０％"])(
    "flags %s", text => expect(validateReply({ mensajes: [text] })).toEqual({ code: "pricing" }));
  it.each(["prueba gratis de 30 días", "30 días gratis", "30 dias de teste grátis", "free 30-day trial",
    "a 30-day free trial", "30‑day free trial", "en una semana", "Visita www.mesapay.co",
    "https://www.mesapay.co/ayuda", "Usamos la versión 2.0 del sistema", "Abrimos a las 10.30", "Por ej.Puedes probar"])(
    "allows %s", text => expect(validateReply({ mensajes: [text] })).toEqual({ messages: [text] }));
  it("checks a commitment against the approved expression, not a client's request", () => {
    const mensajes = ["Gratis para siempre"];
    expect(validateReply({ mensajes }, "Gratis para siempre")).toEqual({ messages: mensajes });
    expect(validateReply({ mensajes }, "gratis por un día", mensajes)).toEqual({ code: "pricing" });
    expect(validateReply({ mensajes: ["Lo tienes hoy mismo"] }, "Hoy mismo")).toEqual({ messages: ["Lo tienes hoy mismo"] });
  });
});
