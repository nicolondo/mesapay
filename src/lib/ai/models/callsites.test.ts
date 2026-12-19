import type Anthropic from "@anthropic-ai/sdk";
import { beforeEach, expect, it, vi } from "vitest";
import { extractMenuFromDocument, extractBankCertificate, extractRutData, extractInventoryImport, extractPurchaseInvoice } from "@/lib/anthropic";
import { runInsightsAgent } from "../insightsAgent";
import { generateMenuDescriptions } from "@/lib/menuDescribe";
import { getContentTranslations } from "@/lib/translateContent";
import { claudeClient } from "@/lib/whatsapp/agent/client";
import { judgeClient, judgeRequest } from "@/lib/whatsapp/agent/judge";
import { summaryClient, summaryRequest } from "@/lib/whatsapp/agent/summary";

const mock = vi.hoisted(() => {
  const send = vi.fn();
  const messages = { create: send, stream: (body: unknown) => ({ finalMessage: () => send(body) }) };
  return { send, sdk: { messages, beta: { messages } }, resolve: vi.fn() };
});
vi.mock("./client", () => ({ getClient: () => mock.sdk, optionalClient: () => mock.sdk }));
vi.mock("./store", () => ({ resolveModel: mock.resolve }));
vi.mock("@/lib/menuAiConfig", () => ({ getMenuAiClient: () => mock.sdk, MenuAiError: class extends Error {} }));
vi.mock("@/lib/db", () => ({ db: { translation: { findMany: async () => [] } } }));

const client = mock.sdk as unknown as Anthropic;
const pdf = { kind: "pdf" as const, data: Buffer.from("mock") };
const insights = (maxIterations: number) => runInsightsAgent({
  client, maxIterations, system: "test", messages: [{ role: "user", content: "test" }],
  ctx: { scope: { kind: "restaurant", restaurantId: "id" }, timezone: "America/Bogota" }, executeTool: vi.fn(),
});
const cases = {
  menuImport: () => extractMenuFromDocument(pdf),
  certificate: () => extractBankCertificate(pdf),
  rut: () => extractRutData(pdf),
  invoice: () => extractPurchaseInvoice(pdf),
  inventory: () => extractInventoryImport(pdf),
  insights: () => insights(1),
  insightsFinal: () => insights(0),
  menu: () => generateMenuDescriptions([{ id: "i", name: "A", categoryLabel: "B" }]),
  translation: () => getContentTranslations("en", [{ entityType: "MenuItem", entityId: "i", field: "name", text: "A" }], { generateMissing: true }),
  whatsapp: () => claudeClient(client)({ model: "old", max_tokens: 16000, messages: [], fallbacks: "default" }),
  judge: () => judgeClient(client)(judgeRequest({ customer: [], candidate: [], facts: "" })),
  whatsappSummary: () => summaryClient(client)(summaryRequest(null, [], "America/Bogota")),
};
beforeEach(() => {
  mock.resolve.mockReset().mockResolvedValueOnce({ id: "old", maxTokens: 64000, efforts: ["medium"] })
    .mockResolvedValue({ id: "new", maxTokens: 256, efforts: [] });
  mock.send.mockReset();
});
for (const [name, run] of Object.entries(cases)) {
  it.each([404, 401, 400, 429, 529])("%i " + name + " limita reintentos y reconstruye los parámetros", async status => {
    mock.send.mockRejectedValue({ status, error: { error: { type: "not_found_error", message: "model: old was retired" } } });
    await run().catch(() => undefined);
    const bodies = mock.send.mock.calls.map(([body]) => body);
    expect(bodies.map(body => body.model)).toEqual(status === 404 ? ["old", "new"] : ["old"]);
    if (status === 404) {
      expect(bodies[1].messages).toEqual(bodies[0].messages);
      expect(bodies[1].max_tokens).toBe(256);
      expect(bodies[1].output_config?.effort).toBeUndefined();
      expect(bodies[1].output_config?.format).toEqual(bodies[0].output_config?.format);
    }
  });
}
