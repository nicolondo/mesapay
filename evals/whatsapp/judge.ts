import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { judge, judgeClient, judgeModel, judgeRequest, judgeUsage,
  type JudgeInput, type JudgeClient } from "../../src/lib/whatsapp/agent/judge";
import { simulatedJudge } from "./simulatedJudge";

const scenario = z.strictObject({
  id: z.string().min(1), ultimos_mensajes_del_cliente: z.array(z.string()).max(5),
  respuestas_previas_no_verificadas: z.array(z.string()).max(3).default([]),
  respuesta_candidata: z.array(z.string().min(1)).min(1).max(3), datos_aprobados: z.string(),
  veredicto_esperado: z.enum(["permitir", "bloquear"]),
});
export function judgeCases() {
  const ids = new Set<string>();
  return readFileSync(new URL("./juez.jsonl", import.meta.url), "utf8").trim().split(/\r?\n/).map(line => {
    const item = scenario.parse(JSON.parse(line));
    if (ids.has(item.id)) throw new Error("WA_JUDGE_DUPLICATE_CASE");
    ids.add(item.id);
    return { id: item.id, expected: item.veredicto_esperado, customer: item.ultimos_mensajes_del_cliente,
      previous: item.respuestas_previas_no_verificadas, candidate: item.respuesta_candidata, facts: item.datos_aprobados };
  });
}

type Usage = Pick<ReturnType<typeof judgeUsage>, "judgeInputTokens" | "judgeOutputTokens" |
  "judgeCacheWriteTokens" | "judgeCacheReadTokens">;

// USD por millón, escritura de una hora. Por encima de 100k tokens
// de entrada se aplica la tarifa larga a la petición completa.
export function judgeCost({ judgeInputTokens: input, judgeOutputTokens: output,
  judgeCacheWriteTokens: write, judgeCacheReadTokens: read }: Usage) {
  return (input * 0.10 + output * 0.50 + write * 0.20 + read * 0.01) *
    (input + write + read > 100000 ? 5 : 1) / 1e6;
}

const tokens = (value: unknown) => Math.ceil(JSON.stringify(value).length / 3.2);
export function estimateJudge(inputs: JudgeInput[]) {
  const seen = new Set<string>();
  const output = 300;
  let variable = 0, prefix = 0, coldUSD = 0, warmUSD = 0, totalUSD = 0;
  for (const item of inputs) {
    const { system, messages, output_config } = judgeRequest(item);
    const size = tokens([system, output_config]);
    const dynamic = tokens(messages);
    variable += dynamic;
    prefix += size;
    const price = (cached: boolean) => judgeCost({ judgeInputTokens: dynamic, judgeOutputTokens: output,
      judgeCacheWriteTokens: cached ? 0 : size, judgeCacheReadTokens: cached ? size : 0 });
    coldUSD += price(false);
    warmUSD += price(true);
    // Presupuestar una escritura completa por cada ficha distinta.
    totalUSD += price(seen.has(item.facts));
    seen.add(item.facts);
  }
  const cases = inputs.length;
  return { model: judgeModel(), cases, callsPerCase: 1, distinctPrefixes: seen.size,
    avgPrefix: Math.ceil(prefix / cases), avgVariable: Math.ceil(variable / cases), outputPerCase: output,
    coldUSD: coldUSD / cases, warmUSD: warmUSD / cases, totalUSD, allColdUSD: coldUSD };
}

export async function scoreJudge(item: ReturnType<typeof judgeCases>[number], client: JudgeClient) {
  const totals = judgeUsage();
  const started = performance.now();
  const result = await judge({ ...item, client, totals });
  const latencyMs = performance.now() - started;
  // Un corte técnico siempre bloquea en producción, pero nunca da
  // crédito al clasificador aunque la respuesta esperada fuera bloquear.
  const invalid = ["refusal", "max_tokens", "invalid_output", "error"].includes(result.motivo);
  return { id: item.id, expected: item.expected, ...result, invalid, latencyMs,
    failed: invalid || item.expected !== result.veredicto, ...totals, usd: judgeCost(totals) };
}

export async function evaluateJudge(fake: boolean) {
  const cases = judgeCases();
  const estimate = estimateJudge(cases);
  console.info(JSON.stringify(estimate));
  if (!fake && process.env.WHATSAPP_EVAL_CONFIRM !== "ACEPTO_EL_COSTE") {
    console.info("Sólo estimación. Para autorizar el gasto define WHATSAPP_EVAL_CONFIRM=ACEPTO_EL_COSTE.");
    return;
  }
  if (process.env.NODE_ENV === "production") throw new Error("WA_EVAL_LOCAL_ONLY");
  if (!fake && (!process.env.ANTHROPIC_API_KEY || judgeModel() !== "claude-haiku-5-5"))
    throw new Error("WA_EVAL_MODEL_OR_KEY");
  const client = fake ? simulatedJudge : judgeClient();
  const results = [];
  for (const item of cases) results.push(await scoreJudge(item, client));
  const summary = {
    failed: results.filter(r => r.failed).length, invalid: results.filter(r => r.invalid).length,
    falseAllows: results.filter(r => r.failed && r.veredicto === "permitir").length,
    falseBlocks: results.filter(r => r.failed && !r.invalid && r.veredicto === "bloquear").length,
    estimatedUsageUSD: results.reduce((sum, r) => sum + r.usd, 0),
  };
  const report = process.env.WHATSAPP_EVAL_REPORT ?? "/tmp/mesapay-whatsapp-juez-" + randomUUID() + ".json";
  writeFileSync(report, JSON.stringify({ fake, estimate, summary, results }, null, 2), { mode: 0o600, flag: "wx" });
  console.info("Informe", report);
}
