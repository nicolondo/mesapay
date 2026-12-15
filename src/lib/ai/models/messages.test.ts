import { expect, it } from "vitest";
import { describeModel, type Effort } from "./catalog";
import { invoiceBudget, limits } from "./messages";
import type { ModelInfo } from "@anthropic-ai/sdk/resources/models";

function fixture(id: string, max_tokens: number, levels: Effort[], supported = true) {
  return describeModel({ id, created_at: "2026-10-01", max_tokens,
    capabilities: { effort: { supported, ...Object.fromEntries(levels.map(level => [level, { supported: true }])) } },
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
  expect(invoiceBudget(fixture("claude-haiku-4-5", 16000, []), 0)).toBe(8192);
});
