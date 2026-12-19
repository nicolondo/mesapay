import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import type { ModelInfo } from "@anthropic-ai/sdk/resources/models";
import { extractMenuFromDocument, extractBankCertificate, extractRutData, extractInventoryImport, extractPurchaseInvoice } from "@/lib/anthropic";
import { runInsightsAgent } from "../insightsAgent";
import { generateMenuDescriptions } from "@/lib/menuDescribe";
import { getContentTranslations } from "@/lib/translateContent";
import { chooseExpenseAccountWithAi, suggestAccountWithAi } from "@/lib/erp/chartAi";
import { claudeClient, respond, usage } from "@/lib/whatsapp/agent/client";
import type { ToolSession } from "@/lib/whatsapp/agent/tools";
import { judgeClient, judgeRequest } from "@/lib/whatsapp/agent/judge";
import { summaryClient, summaryRequest } from "@/lib/whatsapp/agent/summary";
import { decideInvoiceCandidatesWithAi } from "@/lib/erp/invoiceCandidateAi";
import { describeModel, preferredFor, type Usage } from "./catalog";

const m = vi.hoisted(() => {
  const send = vi.fn();
  const sdk = {
    messages: {
      create: (...args: unknown[]) => send("create", ...args),
      stream: (...args: unknown[]) => ({ finalMessage: () => send("stream", ...args) }),
    },
    beta: { messages: { create: (...args: unknown[]) => send("beta", ...args) } },
  };
  // Cuentas de gasto SOLO mientras corre «chartExpense»: el plan de los demás
  // casos (y su huella) no cambia.
  return { send, sdk, resolve: vi.fn(), expenseAccounts: [] as Array<Record<string, unknown>> };
});
vi.mock("./client", () => ({ getClient: () => m.sdk, optionalClient: () => m.sdk }));
vi.mock("./store", () => ({ resolveModel: m.resolve }));
vi.mock("@/lib/menuAiConfig", () => ({ getMenuAiClient: () => m.sdk, MenuAiError: class extends Error {} }));
vi.mock("@/lib/db", () => ({ db: { translation: { findMany: async () => [] } } }));
vi.mock("@/lib/env", () => ({ env: new Proxy({}, { get: () => true }) }));
vi.mock("@/lib/erp/ledger", () => ({ loadChartOfAccounts: async () => [
  { code: "11", name: "Caja", type: "activo", nature: "debito", level: 2, postable: false, active: true },
  ...m.expenseAccounts,
] }));

const sdk = m.sdk as unknown as Anthropic;
const pdf = { kind: "pdf" as const, data: Buffer.from("mock") };
const pulse = (maxIterations: number) => runInsightsAgent({
  client: sdk, maxIterations, system: "test", messages: [{ role: "user", content: "test" }],
  tools: [{ name: "test", input_schema: { type: "object" } }],
  ctx: { scope: { kind: "restaurant", restaurantId: "id" }, timezone: "America/Bogota" }, executeTool: vi.fn(),
});
const agent = (totals = usage()) => respond({
  client: claudeClient(sdk), model: "claude-opus-5-5", effort: "high", facts: "", messages: [],
  session: {} as ToolSession, judge: vi.fn(), customer: [], previous: [], totals, active: async () => true,
});
const general = "claude-haiku-4-5";
const chooseExpense = async () => {
  m.expenseAccounts = [{ code: "513505", name: "Servicios públicos", type: "gasto", nature: "debito", level: 6, postable: true, active: true }];
  try {
    return await chooseExpenseAccountWithAi({ restaurantId: "r", input: { description: "Recibo de luz" } });
  } finally {
    m.expenseAccounts = [];
  }
};
const cases = [
  ["menuImport", () => extractMenuFromDocument(pdf), general, 64000],
  ["certificate", () => extractBankCertificate(pdf), general, 512],
  ["rut", () => extractRutData(pdf), general, 512],
  ["invoice", () => extractPurchaseInvoice(pdf), general, 32000],
  ["inventory", () => extractInventoryImport(pdf), general, 16000],
  ["insights", () => pulse(1), "claude-sonnet-5-5", 8000, "medium"],
  ["insightsFinal", () => pulse(0), "claude-sonnet-5-5", 8000, "medium"],
  ["menu", () => generateMenuDescriptions([{ id: "i", name: "A", categoryLabel: "B" }]), general, 8192],
  ["translation", () => getContentTranslations("en", [{ entityType: "MenuItem", entityId: "i", field: "name", text: "A" }], { generateMissing: true }), general, 8192],
  // Envíos que cambian respecto de main (ver sus huellas abajo).
  ["chart", () => suggestAccountWithAi({ restaurantId: "r", description: "Bancos" }), general, 4096],
  ["chartExpense", chooseExpense, general, 4096],
  ["ingredientMatch", () => decideInvoiceCandidatesWithAi({ locale: "es", lines: [{
    sourceLineIndex: 0, text: "ANGELICA ZAPATA MALBEC 750 ML", unit: "und",
    candidates: [{ id: "i", name: "Vino Angelica Zapata Malbec", measureKind: "count", active: true, presentations: [], conflicts: [] }],
  }] }), general, 4096],
  ["whatsapp", () => agent(), "claude-opus-5-5", 16000, "high"],
  ["judge", () => judgeClient(sdk)(judgeRequest({ customer: [], candidate: [], facts: "" })), "claude-haiku-5-5", 4000, "low"],
  ["whatsappSummary", () => summaryClient(sdk)(summaryRequest(null, [], "America/Bogota")), "claude-haiku-5-5", 2000, "low"],
] as const;

// Peticiones de origin/main (7e74b3f1). La huella incluye los prompts, el formato,
// tools, tool_choice, betas, fallbacks, método de transporte y opciones del SDK.
// Ordenar las claves evita depender del orden de construcción del objeto.
function fingerprint(call: unknown[]) {
  const body = JSON.stringify(call, (_, value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value);
  return createHash("sha256").update(body).digest("hex");
}
const baseline: Record<string, string> = {
  menuImport: "a89bf62d1a6b9a91332653c76877350f7c48ecd2b99da7e4adf6a0e03ba68f3e",
  certificate: "e4223bac29219c219fc7f666baf95b28045e5d4b1520ba0aa570168fe5c10e25",
  rut: "060beeb503eb75b2397d13747a7a42f01839b93c8db4d0b63222b06ea930a584",
  invoice: "110e987eec5ecba55caa8f63f7b0866e808d50e5f81df3d03ae0f695909de1e9",
  invoiceRetry: "54528a52676f9e0ee364191c13a165cef2f5ae2c4c98256bad547106ddf277ba",
  inventory: "e070adc65621a19598beaf9700d2ffaa19c048d4df70f8d70b049b8181368530",
  insights: "65681817492379cff102b7cd50f89c4f13e873a62f99402b6e8c370f33730a1d",
  insightsFinal: "78f7a8ed1b548d487d2b26d708155b5fa696cfc3eb85d638f9a988c2f6a77921",
  menu: "36a6cf735bbeb755795a4ecb1f0a3076d9dc215a919ff36d8b84cd8c084fea2d",
  translation: "957132f4bb9b4a2a215e397ef62c65732594744a32ae18379284b745c986cf76",
  // Cambio deliberado (fix/ia-modelos-compatibilidad): sin tools ni tool_choice
  // forzado; output_config.format con el mismo esquema (additionalProperties:
  // false) y max_tokens 1024 → 4096 para el razonamiento de los Haiku nuevos.
  // Huella anterior: af197339ef517984612e633958d660543f059c3d38b0acf77c20b5778deff784
  chart: "8597754b9f7e5b5da34fb2d40e21437181567cbad649172b2b0cce4ab6de8fb6",
  // Cambio deliberado, mismo criterio que chart: sin tools ni tool_choice
  // forzado; output_config.format con code/reason (additionalProperties:
  // false), system y prompt sin mencionar la herramienta, max_tokens 1024 →
  // 4096. Las opciones del SDK ({ timeout: 15_000, maxRetries: 0 }) no cambian.
  // Huella de #699: bfa50245bbbf8452d0061e20ddc2259b146bca541513247684ba69db5577ebbe
  chartExpense: "1cc578b8f4a727418e5e2d4fbad0a2753e34497865cd92ea28652df8915dd499",
  // Uso nuevo (fix/insumos-duplicados-facturas): salida estructurada con
  // json_schema, sin tools ni tool_choice, max_tokens 4096, { timeout: 15_000,
  // maxRetries: 0 }; textos de la factura solo en el mensaje del usuario.
  ingredientMatch: "7e016f92338265ea808039c452beffbd2a3a78f29d2a73f9ec51e0061f249578",
  whatsapp: "98f366644f1c7ca59cceb79e7b88ff0b3467d757da6776c9696a531def3deedb",
  judge: "9e917abbb82db65933c5bd6370e3df9b20e350fbf3f70b2bacecf9f3beae2a00",
  // Nueva en esta rama (resúmenes por chat): fija el envío a partir de aquí.
  whatsappSummary: "4e39c41f62cfb4a807ddcd6a300100008d3c498a8a8a4a63aee5616036490a66",
};

for (const [name, run, id, tokens, effort] of cases) {
  it.each([true, false])(name + " conserva el envío completo de main (metadatos: %s)", async known => {
    m.resolve.mockReset().mockImplementation((_: unknown, use: Usage) => describeModel({
      id: preferredFor(use), max_tokens: known ? 64000 : null,
      capabilities: known ? { image_input: { supported: true }, pdf_input: { supported: true },
        structured_outputs: { supported: true }, effort: { supported: true, low: { supported: true },
          medium: { supported: true }, high: { supported: true } } } : null,
    } as ModelInfo));
    m.send.mockReset().mockRejectedValue(new Error("stop"));
    if (name === "invoice") m.send.mockResolvedValueOnce({ stop_reason: "max_tokens", usage: { output_tokens: 32000 }, content: [] });
    await run().catch(() => undefined);
    const call = m.send.mock.calls[0];
    const body = call[1];
    expect(body.model).toBe(id);
    expect(body.max_tokens).toBe(tokens);
    expect(body.output_config?.effort).toBe(effort);
    expect(body.thinking).toBeUndefined();
    // Ningún uso fuerza la herramienta: un reemplazo de la familia podría rechazarlo con 400.
    expect(["tool", "any"]).not.toContain(body.tool_choice?.type);
    expect(fingerprint(call)).toBe(baseline[name]);
    if (name === "chartExpense" || name === "ingredientMatch") {
      expect(call[0]).toBe("create");
      expect(body.tools).toBeUndefined();
      expect(body.output_config.format.type).toBe("json_schema");
      expect(call[2]).toEqual({ timeout: 15_000, maxRetries: 0 });
    }
    if (name === "invoice") {
      const second = m.send.mock.calls[1];
      expect(second[1].max_tokens).toBe(64000);
      expect(second[2].signal).toBeInstanceOf(AbortSignal);
      expect(second[2].signal).toBe(call[2].signal);
      expect(fingerprint(second)).toBe(baseline.invoiceRetry);
    }
  });
}

it("WhatsApp registra en servedModel la respuesta real tras el 404", async () => {
  const totals = usage();
  m.resolve.mockReset().mockResolvedValueOnce({ id: "old", efforts: ["high"] }).mockResolvedValue({ id: "next", efforts: ["high"] });
  m.send.mockReset().mockRejectedValueOnce({ status: 404, error: { type: "not_found_error", message: "model: old" } })
    .mockResolvedValueOnce({ model: "next-dated", stop_reason: "refusal", usage: { input_tokens: 1, output_tokens: 1 } });
  await agent(totals);
  expect(m.send.mock.calls.map(([, body]) => body.model)).toEqual(["old", "next"]);
  expect(totals.servedModel).toBe("next-dated");
});
