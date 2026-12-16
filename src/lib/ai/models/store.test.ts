import Anthropic from "@anthropic-ai/sdk";
import { expect, it, vi } from "vitest";
import { fetchModels, REFRESH_MS, REQUEST_WAIT_MS, RETRY_WAIT_MS, resolveModel, resolveUses } from "./store";
import type { AiModelCatalog } from "@prisma/client";

const state = vi.hoisted(() => ({ row: null as AiModelCatalog | null, read: vi.fn() }));
vi.mock("@/lib/db", () => {
  const catalog = {
    findUnique: async () => { await state.read(); return state.row; },
    findUniqueOrThrow: async () => state.row,
    createMany: async ({ data }: { data: AiModelCatalog[] }) => {
      state.row = { ...data[0], updatedAt: new Date(), failedSince: null, checkedAt: null };
    },
    update: async ({ data }: { data: Partial<AiModelCatalog> }) =>
      state.row = { ...state.row!, ...data, updatedAt: new Date() },
    updateMany: async ({ data }: { data: Partial<AiModelCatalog> }) => {
      state.row = { ...state.row!, ...data, updatedAt: new Date() };
      return { count: 1 };
    },
  };
  const tx = { aiModelCatalog: catalog, $queryRaw: vi.fn(), aiModelPreference: { findMany: async () => [] } };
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
    await expect(resolveModel(client, "insights", ["claude-sonnet-5-5"])).rejects.toThrow("no_confirmed_replacement");
    expect(transport).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("envía el preferido incluso si PostgreSQL falla o no responde dentro del plazo", async () => {
  const { withModel } = await import("./retry");
  const client = new Anthropic({ apiKey: "db-failure", fetch: vi.fn() });
  const send = vi.fn(async ({ id }: { id: string }) => id);
  state.read.mockRejectedValueOnce(new Error("db down")).mockImplementationOnce(() => new Promise(() => {}));
  expect(await withModel(client, "documents", send)).toBe("claude-haiku-4-5");
  vi.useFakeTimers();
  try {
    const pending = withModel(client, "insights", send);
    await vi.advanceTimersByTimeAsync(REQUEST_WAIT_MS);
    expect(await pending).toBe("claude-sonnet-5-5");
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("no decide una retirada con una página incompleta que no trae el cursor siguiente", async () => {
  const transport = vi.fn(async () => json({ data: [release("claude-sonnet-6-0")], has_more: true, last_id: null }));
  const client = new Anthropic({ apiKey: "bad-page", fetch: transport });
  await expect(fetchModels(client, ["claude-sonnet-5-5"])).rejects.toThrow("catalog_incomplete");
});

it("tras un 404 espera al catálogo como mucho RETRY_WAIT_MS (5 s) y entonces devuelve el 404", async () => {
  const client = new Anthropic({ apiKey: "retry-deadline", fetch: vi.fn() });
  // PostgreSQL no responde: ni el catálogo ni el refresco de otro proceso llegan nunca.
  state.read.mockImplementation(() => new Promise(() => {}));
  vi.useFakeTimers();
  try {
    let settled: string | undefined;
    const pending = resolveModel(client, "insights", ["claude-sonnet-5-5"])
      .then(() => { settled = "resolved"; }, (e: Error) => { settled = e.message; });
    await vi.advanceTimersByTimeAsync(REQUEST_WAIT_MS * 4);
    expect(settled).toBeUndefined(); // la ruta tras 404 no corta a los 250 ms
    await vi.advanceTimersByTimeAsync(RETRY_WAIT_MS - REQUEST_WAIT_MS * 4 - 1);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(settled).toBe("no_confirmed_replacement");
  } finally {
    vi.useRealTimers();
    state.read.mockReset();
  }
});
