vi.mock("@/lib/ai/models/store", () => ({
  resolveModel: async (_client: unknown, _usage: string, rejected?: string[]) => ({ id: rejected ? "next" : m.env.ANTHROPIC_MODEL, maxTokens: 8192 }),
}));
// "Sugerir con IA": la propuesta del modelo se valida SIEMPRE en código —
// una sugerencia válida pasa con la madre y el tipo heredados; una con
// código que no empieza por la madre propuesta se rechaza.
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  create: vi.fn(),
  env: { ANTHROPIC_API_KEY: "test-key" as string | undefined, ANTHROPIC_MODEL: "claude-test" },
}));
vi.mock("@/lib/anthropic", () => ({
  getClient: () => ({ messages: { create: m.create } }),
}));
vi.mock("@/lib/env", () => ({ env: m.env }));
vi.mock("./ledger", () => ({
  loadChartOfAccounts: async () => [
    { code: "1", name: "Activo", type: "activo", nature: "debito", level: 1, parentCode: null, postable: false, active: true },
    { code: "11", name: "Efectivo", type: "activo", nature: "debito", level: 2, parentCode: "1", postable: false, active: true },
    { code: "1110", name: "Bancos", type: "activo", nature: "debito", level: 4, parentCode: "11", postable: false, active: true },
    { code: "111005", name: "Bancos nacionales", type: "activo", nature: "debito", level: 6, parentCode: "1110", postable: true, active: true },
    { code: "2380", name: "Acreedores varios", type: "pasivo", nature: "credito", level: 4, parentCode: "23", postable: false, active: true },
    { code: "238030", name: "Propinas por pagar", type: "pasivo", nature: "credito", level: 6, parentCode: "2380", postable: true, active: true },
  ],
}));

import { suggestAccountWithAi, validateSuggestion } from "./chartAi";

// Salida estructurada: el modelo devuelve el JSON como texto y termina su turno.
const toolReply = (input: Record<string, unknown>) => ({
  stop_reason: "end_turn",
  content: [{ type: "text", text: JSON.stringify(input) }],
});

beforeEach(() => {
  vi.clearAllMocks();
  m.env.ANTHROPIC_API_KEY = "test-key";
});

describe("suggestAccountWithAi", () => {
  it("una sugerencia válida pasa, con tipo/naturaleza de la madre y aviso de traslado", async () => {
    m.create.mockResolvedValue(
      toolReply({
        parentCode: "111005",
        code: "11100501",
        name: "Bancolombia ahorros",
        type: "activo",
        note: "Detalla la cuenta de bancos por entidad.",
      }),
    );
    const r = await suggestAccountWithAi({
      restaurantId: "r1",
      description: "cuenta de ahorros Bancolombia",
      country: "CO",
    });
    expect(r).toEqual({
      ok: true,
      suggestion: {
        parentCode: "111005",
        parentName: "Bancos nacionales",
        code: "11100501",
        name: "Bancolombia ahorros",
        type: "activo",
        nature: "debito",
        note: "Detalla la cuenta de bancos por entidad.",
      },
      warnings: ["parent_postable"],
    });
    // Salida estructurada con esquema, sin tool_choice forzado (un modelo de
    // reemplazo puede rechazarlo con 400), y el plan del comercio en el prompt.
    const call = m.create.mock.calls[0][0];
    expect(call.model).toBe("claude-test");
    expect(call.tools).toBeUndefined();
    expect(call.tool_choice).toBeUndefined();
    expect(call.output_config.format.type).toBe("json_schema");
    expect(call.output_config.format.schema).toMatchObject({
      type: "object", additionalProperties: false,
      required: ["parentCode", "code", "name", "type", "note"],
    });
    expect(call.messages[0].content).toContain("111005 · Bancos nacionales · imputable");
    expect(call.messages[0].content).toContain('"cuenta de ahorros Bancolombia"');
  });

  it.each([
    ["rechazo", { stop_reason: "refusal", content: [] }],
    ["corte por max_tokens", { stop_reason: "max_tokens", content: [{ type: "text", text: '{"parentCode":"111005","code":"1110' }] }],
    ["texto que no es JSON", { stop_reason: "end_turn", content: [{ type: "text", text: "Te sugiero la 11100501" }] }],
    ["un array en vez de un objeto", { stop_reason: "end_turn", content: [{ type: "text", text: '[{"code":"11100501"}]' }] }],
  ])("%s → ai_invalid, nunca un fragmento", async (_name, reply) => {
    m.create.mockResolvedValue(reply);
    const r = await suggestAccountWithAi({ restaurantId: "r1", description: "x" });
    expect(r).toEqual({ ok: false, error: "ai_invalid", detail: "no_structured_output" });
  });

  it("rechaza un código que no empieza por la madre propuesta", async () => {
    m.create.mockResolvedValue(
      toolReply({
        parentCode: "111005",
        code: "23803001",
        name: "Propinas meseros",
        type: "pasivo",
        note: "x",
      }),
    );
    const r = await suggestAccountWithAi({ restaurantId: "r1", description: "propinas por pagar a meseros" });
    expect(r).toEqual({ ok: false, error: "ai_invalid", detail: "bad_prefix" });
  });

  it("rechaza un código ya ocupado y uno con forma inválida", async () => {
    m.create.mockResolvedValue(
      toolReply({ parentCode: "1110", code: "111005", name: "Dup", type: "activo", note: "x" }),
    );
    expect(await suggestAccountWithAi({ restaurantId: "r1", description: "otra de bancos" })).toEqual({
      ok: false,
      error: "ai_invalid",
      detail: "code_taken",
    });
    m.create.mockResolvedValue(
      toolReply({ parentCode: "1110", code: "1110-5", name: "Rara", type: "activo", note: "x" }),
    );
    expect(await suggestAccountWithAi({ restaurantId: "r1", description: "otra de bancos" })).toEqual({
      ok: false,
      error: "ai_invalid",
      detail: "bad_code",
    });
  });

  it("si la madre propuesta es una antecesora lejana, usa la inmediata y avisa", async () => {
    m.create.mockResolvedValue(
      toolReply({ parentCode: "1110", code: "11100502", name: "Davivienda", type: "pasivo", note: "x" }),
    );
    const r = await suggestAccountWithAi({ restaurantId: "r1", description: "cuenta Davivienda" });
    expect(r).toMatchObject({
      ok: true,
      suggestion: { parentCode: "111005", code: "11100502", type: "activo" },
      warnings: expect.arrayContaining(["parent_replaced", "type_mismatch", "parent_postable"]),
    });
  });

  it("sin API key o con la API caída → ai_unavailable, sin tocar nada", async () => {
    m.env.ANTHROPIC_API_KEY = undefined;
    expect(await suggestAccountWithAi({ restaurantId: "r1", description: "lo que sea" })).toEqual({
      ok: false,
      error: "ai_unavailable",
    });
    expect(m.create).not.toHaveBeenCalled();

    m.env.ANTHROPIC_API_KEY = "test-key";
    m.create.mockRejectedValue(new Error("boom"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await suggestAccountWithAi({ restaurantId: "r1", description: "lo que sea" })).toEqual({
      ok: false,
      error: "ai_unavailable",
    });
    err.mockRestore();
  });

  it("la sugerencia respeta la madre elegida cuando se pasa parentCodeHint", async () => {
    m.create.mockResolvedValue(
      toolReply({ parentCode: "238030", code: "23803001", name: "Propinas meseros", type: "pasivo", note: "x" }),
    );
    await suggestAccountWithAi({ restaurantId: "r1", description: "propinas de meseros", parentCodeHint: "238030" });
    expect(m.create.mock.calls[0][0].messages[0].content).toContain("cuenta madre 238030");
  });
});

describe("validateSuggestion (puro)", () => {
  const plan = [
    { code: "5135", name: "Servicios", type: "gasto" as const, nature: "debito" as const, postable: false, active: true },
    { code: "513505", name: "Aseo y vigilancia", type: "gasto" as const, nature: "debito" as const, postable: true, active: true },
  ];
  it("valida nombre y madre inactiva con los mismos errores del alta", () => {
    expect(validateSuggestion({ parentCode: "5135", code: "513510", name: "A", type: "gasto" }, plan)).toEqual({
      ok: false,
      error: "ai_invalid",
      detail: "bad_name",
    });
    const inactivo = [plan[0]!, { ...plan[1]!, active: false }];
    expect(
      validateSuggestion({ parentCode: "513505", code: "51350501", name: "Vigilancia", type: "gasto" }, inactivo),
    ).toEqual({ ok: false, error: "ai_invalid", detail: "bad_parent" });
  });
});

it.each([404, 400, 401, 429, 529])("plan de cuentas, reintento sólo por modelo retirado (%i)", async status => {
  m.create.mockRejectedValue({ status, error: { type: "not_found_error", message: "model: claude-test" } });
  await suggestAccountWithAi({ restaurantId: "r1", description: "Bancos" });
  expect(m.create.mock.calls.map(([body]) => body.model)).toEqual(status === 404 ? ["claude-test", "next"] : ["claude-test"]);
});
