import Anthropic from "@anthropic-ai/sdk";
import { expect, it, vi } from "vitest";
import { fetchModels, REFRESH_MS, resolveModel, resolveUses } from "./store";
import type { AiModelCatalog } from "@prisma/client";

const state = vi.hoisted(() => ({ row: null as AiModelCatalog | null }));
vi.mock("@/lib/db", () => {
  const catalog = {
    findUnique: async () => state.row,
    upsert: async ({ create }: { create: AiModelCatalog }) => state.row = { ...create, updatedAt: new Date() },
  };
  const tx = { aiModelCatalog: catalog, $executeRaw: vi.fn(), aiModelPreference: { findMany: async () => [] } };
  return { db: { ...tx, $transaction: (fn: (client: typeof tx) => unknown) => fn(tx) } };
});

const release = (id: string) => ({ id, type: "model", created_at: "2026-10-10", max_tokens: 64000 });
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
it("itera el paginador del SDK real con transporte simulado y resuelve el alias", async () => {
  const dated = "claude-haiku-4-5-20251001";
  const transport = vi.fn(async (url: RequestInfo | URL) => {
    const page = new URL(String(url));
    if (page.pathname.endsWith("claude-haiku-4-5")) return json(release(dated));
    const more = !page.searchParams.has("after_id");
    const id = more ? "claude-sonnet-5-5" : dated;
    return json({ data: [release(id)], has_more: more, first_id: id, last_id: id });
  });
  const client = new Anthropic({ apiKey: "fixture", fetch: transport });
  const models = await fetchModels(client, ["claude-haiku-4-5"]);
  expect(models.map(m => m.id)).toEqual(["claude-sonnet-5-5", dated, "claude-haiku-4-5"]);
  expect(transport).toHaveBeenCalledTimes(3);
});
it("reutiliza el catálogo y vuelve a comprobar cuando vence", async () => {
  const transport = vi.fn(async () => json({ data: [release("claude-sonnet-5-5")], has_more: false }));
  const client = new Anthropic({ apiKey: "fixture", fetch: transport });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    await resolveModel(client, "insights");
    await resolveModel(client, "insights");
    expect(transport).toHaveBeenCalledOnce();
    vi.setSystemTime(Date.now() + REFRESH_MS);
    await resolveModel(client, "insights");
    expect(transport).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("ante una caída el cron informa el fallo y sólo un mensaje normal puede usar la última lista", async () => {
  state.row = null;
  const transport = vi.fn(async () => json({ data: [release("claude-sonnet-5-5")], has_more: false }));
  const client = new Anthropic({ apiKey: "stale-fixture", fetch: transport });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const initial = await resolveUses(client, ["insights"]);
    vi.setSystemTime(Date.now() + REFRESH_MS);
    transport.mockImplementation(async () => new Response("unavailable", { status: 529 }));
    await expect(resolveUses(client, ["insights"])).rejects.toMatchObject({ status: 529 });
    expect((await resolveModel(client, "insights")).id).toBe("claude-sonnet-5-5");
    expect((state.row as AiModelCatalog | null)?.checkedAt).toEqual(initial.checkedAt);
    await expect(resolveModel(client, "insights", ["claude-sonnet-5-5"])).rejects.toMatchObject({ status: 529 });
  } finally {
    vi.useRealTimers();
  }
});
