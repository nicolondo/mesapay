import { randomUUID } from "node:crypto";
import { afterAll, expect, it, vi } from "vitest";
import { db } from "../src/lib/db";
import { GET, POST, PATCH } from "../src/app/api/admin/ai-models/route";
import { scopeFor } from "../src/lib/ai/models/store";
import { incompatibleChecks, withModel } from "../src/lib/ai/models/retry";
import type Anthropic from "@anthropic-ai/sdk";

const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["127.0.0.1", "localhost"].includes(url.hostname) || !/^\/mesapay_.*(?:validation|test)$/.test(url.pathname)) {
  throw new Error("Isolated local database required");
}
const authState = vi.hoisted(() => ({ role: "operator" }));
vi.mock("../src/auth", () => ({ auth: async () => ({ user: { role: authState.role } }) }));
vi.mock("../src/lib/secureApi", () => ({ secureApi: (fn: unknown) => fn }));
vi.mock("../src/lib/ai/models/client", () => ({ optionalClient: () => client }));
vi.mock("../src/lib/menuAiConfig", () => ({ getMenuAiClient: async () => client }));
vi.mock("../src/lib/mailer", async importOriginal => ({
  ...await importOriginal<typeof import("../src/lib/mailer")>(), sendEmail: async () => true,
}));

const ids = ["claude-haiku-4-5", "claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"];
const list = vi.fn(async function* () {
  for (const id of ids) yield {
    id, created_at: id.includes("4-5") ? "2025-10-01" : "2026-10-01", max_tokens: 64000,
    capabilities: { structured_outputs: { supported: true }, pdf_input: { supported: true }, image_input: { supported: true } },
  };
});
const client = { apiKey: randomUUID(), models: { list } } as unknown as Anthropic;
const scope = scopeFor(client);
const req = (method: string, body?: unknown) => new Request("http://localhost/api/admin/ai-models", { method, body: JSON.stringify(body) });
const change = (model: string | null) => PATCH(req("PATCH", { usage: "chart", model }));
afterAll(async () => {
  await db.aiModelEvent.deleteMany({ where: { scope } });
  await db.aiModelCatalog.deleteMany({ where: { scope } });
  await db.$disconnect();
});

it("sólo Admin consulta, comprueba y guarda modelos de la familia y llave correctas", async () => {
  for (const response of [await GET(req("GET")), await POST(req("POST")), await change(ids[0])]) {
    expect(response.status).toBe(403);
  }
  expect(list).not.toHaveBeenCalled();
  authState.role = "platform_admin";
  const initial = await (await GET(req("GET"))).json();
  expect(initial.rows).toHaveLength(9);
  expect(initial.rows).toContainEqual(expect.objectContaining({ usage: "whatsappSummary", preferred: ids[1] }));
  expect(initial.rows[0].status).toBe("unchecked");
  expect(list).not.toHaveBeenCalled();
  const checked = await (await POST(req("POST"))).json();
  expect(list).toHaveBeenCalledOnce();
  expect(JSON.stringify(checked)).not.toContain(scope);
  expect(JSON.stringify(checked)).not.toContain(client.apiKey);
  expect(checked.rows).toContainEqual(expect.objectContaining({ usage: "chart", effective: ids[0], newer: ids[1] }));
  expect((await change(ids[3])).status).toBe(409);
  expect((await change("claude-haiku-99")).status).toBe(409);
  const prior = await db.aiModelPreference.findUnique({ where: { usage: "chart" } });
  try {
    expect((await change(ids[1])).status).toBe(200);
    const saved = await (await GET(req("GET"))).json();
    expect(saved.rows).toContainEqual(expect.objectContaining({ usage: "chart", preferred: ids[1], effective: ids[1] }));
    vi.stubEnv("ANTHROPIC_MODEL", ids[0]);
    expect((await change(ids[1])).status).toBe(409);
    vi.unstubAllEnvs();
    expect((await change(null)).status).toBe(200);
    ids.splice(0, 1);
    const refreshed = await (await POST(req("POST"))).json();
    expect(refreshed.rows).toContainEqual(expect.objectContaining({ usage: "chart", status: "replaced", effective: ids[0] }));
    expect(refreshed.events.some((event: { usage: string }) => event.usage === "chart")).toBe(true);
    // El reemplazo rechaza con 400 una petición de chart: Admin lo muestra.
    const invalid = { status: 400, error: { type: "error", error: { type: "invalid_request_error", message: "output_config.format: not supported" } } };
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(withModel(client, "chart", async () => { throw invalid; })).rejects.toBe(invalid);
    await Promise.all(incompatibleChecks);
    log.mockRestore();
    const flagged = await (await GET(req("GET"))).json();
    expect(flagged.rows).toContainEqual(expect.objectContaining({ usage: "chart", status: "incompatible", effective: ids[0] }));
    expect(flagged.rows).toContainEqual(expect.objectContaining({ usage: "translation", status: "replaced" }));
    expect(flagged.events[0]).toMatchObject({ usage: "chart", kind: "incompatible", effective: ids[0], detail: "invalid_request_error: output_config.format: not supported" });
    // M1: la primera respuesta correcta del reemplazo retira el estado.
    expect(await withModel(client, "chart", async m => m.id)).toBe(ids[0]);
    await Promise.all(incompatibleChecks);
    const cleared = await (await GET(req("GET"))).json();
    expect(cleared.rows).toContainEqual(expect.objectContaining({ usage: "chart", status: "replaced", effective: ids[0] }));
    // M2: si la lista deja de traer la familia, Admin sigue mostrando el
    // reemplazo que se usa (sin confirmar), no el preferido retirado.
    const replacement = ids[0];
    ids.splice(0, ids.length, "claude-sonnet-5-5", "claude-opus-5-5");
    const missing = await (await POST(req("POST"))).json();
    expect(missing.rows).toContainEqual(expect.objectContaining({ usage: "chart", status: "unchecked", effective: replacement }));
    expect(await withModel(client, "chart", async m => m.id)).toBe(replacement);
  } finally {
    vi.unstubAllEnvs();
    await db.aiModelPreference.deleteMany({ where: { usage: "chart" } });
    if (prior) await db.aiModelPreference.create({ data: prior });
  }
});
