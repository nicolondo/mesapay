import { expect, it } from "vitest";
import { describeModel, type Effort } from "./catalog";
import { invoiceBudget, limits, readStructured, readStructuredObject } from "./messages";
import type { ModelInfo } from "@anthropic-ai/sdk/resources/models";

function fixture(id: string, max_tokens: number, levels: Effort[], supported = true) {
  return describeModel({ id, created_at: "2026-10-01", max_tokens,
    capabilities: { effort: { supported, ...Object.fromEntries(["low", "medium", "high", "max"].map(level => [level, { supported: levels.includes(level as Effort) }])) } },
  } as ModelInfo);
}

it.each([
  ["claude-haiku-4-5", 64000, null, 64000],
  ["claude-sonnet-5-5", 8000, "medium", 8000],
  ["claude-opus-5-5", 16000, "high", 16000],
  ["claude-haiku-5-5", 4000, "low", 4000],
] as const)("conserva el presupuesto del uso de %s", (id, requested, effort, budget) => {
  const model = fixture(id, 64000, effort ? [effort] : []);
  expect(limits(model, requested, effort ?? "high")).toEqual({
    model: id, max_tokens: budget, ...(effort ? { output_config: { effort } } : {}),
  });
});
it("respeta el límite publicado y los niveles reales, sin inferir del nombre", () => {
  const model = fixture("future", 3000, ["low", "max"]);
  expect(limits(model, 5000, "medium")).toEqual({ model: model.id, max_tokens: 3000, output_config: { effort: "low" } });
  expect(limits(fixture("unknown", 8000, ["medium"], false), 9000, "medium")).not.toHaveProperty("output_config");
  expect([0,1].map(i => invoiceBudget(fixture("future", 64000, []), i))).toEqual([32000,64000]);
  expect(invoiceBudget(fixture("claude-haiku-4-5", 16000, []), 0)).toBe(16000);
});

it("R2 respeta tokens y esfuerzo cuando el proveedor no publica límites ni niveles", () => {
  const model = describeModel({ id: "future", capabilities: null, max_tokens: null } as ModelInfo);
  expect([0, 1].map(i => invoiceBudget(model, i))).toEqual([32000, 64000]);
  for (const effort of ["low", "medium", "high"] as const) {
    expect(limits(model, 16000, effort)).toEqual({ model: "future", max_tokens: 16000, output_config: { effort } });
  }
  const partial = describeModel({ id: "future", capabilities: { effort: { supported: true } } } as ModelInfo);
  expect(limits(partial, 8000, "medium").output_config?.effort).toBe("medium");
});

it("la salida estructurada sólo se acepta como objeto JSON de un turno terminado", () => {
  const reply = (text: string, stop_reason = "end_turn") => ({ stop_reason, content: [{ type: "text", text }] }) as never;
  expect(readStructuredObject(reply('{"code":"5135"}'))).toEqual({ code: "5135" });
  for (const text of ["[]", '[{"code":"5135"}]', "42", '"5135"', "null", "true"]) {
    expect(readStructuredObject(reply(text))).toBeNull();
  }
  expect(readStructured(reply("[1]"))).toEqual([1]); // el genérico no decide la forma
  expect(readStructuredObject(reply('{"code":"5135"}', "max_tokens"))).toBeNull();
  expect(readStructuredObject(reply('{"code":'))).toBeNull();
});
