import { randomUUID } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { db } from "../src/lib/db";
import { markVerified, needsVerification, REFRESH_MS, resolveModel, resolveUses, scopeFor } from "../src/lib/ai/models/store";
import { incompatibleChecks, withModel } from "../src/lib/ai/models/retry";

// Un reemplazo de modelo no puede dejar una función rota en silencio, y la
// primera petición tras una retirada debe resolverse con el reemplazo.
const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["127.0.0.1", "localhost"].includes(url.hostname) || !/^\/mesapay_.*(?:validation|test)$/.test(url.pathname)) {
  throw new Error("Isolated local database required");
}
type Mail = { subject: string; text: string; idempotencyKey: string };
const mail = vi.hoisted(() => vi.fn<(message: Mail) => Promise<boolean>>(async () => true));
vi.mock("../src/lib/mailer", async importOriginal => ({
  ...await importOriginal<typeof import("../src/lib/mailer")>(), sendEmail: mail,
}));

const old = "claude-sonnet-5-5", next = "claude-sonnet-6-0";
const scopes: string[] = [];
type Item = { id: string; created_at: string; max_tokens: number };
function fake(items: () => string[] | Promise<string[]>) {
  const list = vi.fn(async function* (): AsyncGenerator<Item> {
    for (const id of await items()) yield { id, created_at: id === next ? "2026-12-10" : "2026-10-01", max_tokens: 64000 };
  });
  const client = { apiKey: randomUUID(), models: { list } } as unknown as Anthropic;
  scopes.push(scopeFor(client));
  return { client, list };
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const notFound = (id: string) => ({ status: 404, error: { type: "error", error: { type: "not_found_error", message: "model: " + id } } });
const invalid = { status: 400, error: { type: "error", error: { type: "invalid_request_error", message: "fallbacks: not supported for this model" } } };

let admin: { id: string; email: string };
beforeAll(async () => {
  admin = await db.user.create({ data: {
    email: randomUUID() + "@example.invalid", passwordHash: "!", role: "platform_admin", createdAt: new Date(0),
  } });
});
afterAll(async () => {
  await db.aiModelEvent.deleteMany({ where: { scope: { in: scopes } } });
  await db.aiModelCatalog.deleteMany({ where: { scope: { in: scopes } } });
  await db.user.delete({ where: { id: admin.id } });
  await db.$disconnect();
});

it("400 con un reemplazo activo: un evento y un aviso aunque fallen muchas peticiones a la vez", async () => {
  const { client } = fake(() => [next]);
  await resolveUses(client, ["insights"]); // old retirado: insights usa next
  const scope = scopeFor(client);
  mail.mockClear();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const sends = Array.from({ length: 6 }, () => withModel(client, "insights", async m => {
      expect(m.id).toBe(next);
      throw invalid;
    }).then(() => "ok", e => e));
    // Otro proceso detecta lo mismo a la vez.
    vi.resetModules();
    const other = await import("../src/lib/ai/models/incompatible");
    const parallel = Array.from({ length: 3 }, () => other.recordIncompatible(client, "insights", next, invalid));
    expect(await Promise.all(sends)).toEqual(Array(6).fill(invalid));
    await Promise.all([...parallel, ...incompatibleChecks]);
    const events = await db.aiModelEvent.findMany({ where: { scope, kind: "incompatible" } });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ usage: "insights", preferred: old, effective: next, detail: "invalid_request_error: fallbacks: not supported for this model" });
    const alerts = mail.mock.calls.filter(([m]) => m.idempotencyKey === "ai-model-" + events[0].id);
    expect(alerts).toHaveLength(1);
    expect(alerts[0][0].text).toContain("rechazó una petición");
    expect(log).toHaveBeenCalledWith("ai_model_incompatible", { usage: "insights", model: next });
  } finally {
    log.mockRestore();
  }
});

it("400 con el modelo preferido: ningún evento ni aviso", async () => {
  const { client } = fake(() => [old, next]);
  await resolveUses(client, ["insights"]);
  mail.mockClear();
  await expect(withModel(client, "insights", async () => { throw invalid; })).rejects.toBe(invalid);
  await Promise.all(incompatibleChecks);
  expect(await db.aiModelEvent.count({ where: { scope: scopeFor(client) } })).toBe(0);
  expect(mail).not.toHaveBeenCalled();
});

it("404 con un refresco de 800 ms: la primera petición ya responde con el reemplazo", async () => {
  let retired = false;
  const { client } = fake(async () => {
    await sleep(800);
    return retired ? [next] : [old, next];
  });
  await resolveUses(client, ["insights"]); // catálogo fresco que aún lista old
  retired = true;
  const sent: string[] = [];
  const answer = await withModel(client, "insights", async m => {
    sent.push(m.id);
    if (m.id === old) throw notFound(old);
    return m.id;
  });
  expect(answer).toBe(next);
  expect(sent).toEqual([old, next]);
});

it("404 mientras otro proceso refresca: espera ese refresco en vez de fallar", async () => {
  let retired = false;
  const { client, list } = fake(async () => {
    await sleep(800);
    return retired ? [next] : [old, next];
  });
  await resolveUses(client, ["insights"]);
  retired = true;
  // Caché vencida: una petición normal reserva el refresco y sigue con old.
  await db.aiModelCatalog.update({ where: { scope: scopeFor(client) }, data: { checkedAt: new Date(Date.now() - REFRESH_MS - 1) } });
  const before = list.mock.calls.length;
  const background = resolveUses(client, ["insights"]);
  await sleep(50);
  const answer = await withModel(client, "insights", async m => {
    if (m.id === old) throw notFound(old);
    return m.id;
  });
  await background;
  expect(answer).toBe(next);
  expect(list.mock.calls.length - before).toBeGreaterThanOrEqual(1);
});

it("una llave sin acceso a una familia no cuenta como caída ni repite la consulta", async () => {
  // Sin modelos Opus: WhatsApp conserva su preferido, el resto se confirma.
  const { client, list } = fake(() => [old, "claude-haiku-4-5", "claude-haiku-5-5"]);
  const scope = scopeFor(client);
  await resolveUses(client, ["insights", "documents", "translation", "chart", "whatsapp", "judge"]);
  const row = await db.aiModelCatalog.findUniqueOrThrow({ where: { scope } });
  expect(row).toMatchObject({ failedSince: null, refreshingUntil: null });
  expect(row.checkedAt).not.toBeNull();
  const calls = list.mock.calls.length;
  for (let i = 0; i < 3; i++) expect((await resolveModel(client, "whatsapp")).id).toBe("claude-opus-5-5");
  expect(list.mock.calls.length).toBe(calls);
  expect(await db.aiModelEvent.count({ where: { scope } })).toBe(0);
});

const selectionOf = async (client: Anthropic, usage: string) =>
  ((await db.aiModelCatalog.findUniqueOrThrow({ where: { scope: scopeFor(client) } })).selections as Record<string, {
    preferred: string; effective: string; changedAt: string; verified?: boolean;
  }>)[usage];

it("M1: tras una respuesta correcta del reemplazo, un 400 es del contenido: sin evento ni aviso, y sin más escrituras", async () => {
  const { client } = fake(() => [next]);
  await resolveUses(client, ["insights"]);
  mail.mockClear();
  expect(await withModel(client, "insights", async m => m.id)).toBe(next);
  await Promise.all(incompatibleChecks);
  expect(await selectionOf(client, "insights")).toMatchObject({ effective: next, verified: true });
  // Ya verificado: las respuestas correctas sólo consultan la memoria, sin escribir.
  for (let i = 0; i < 5; i++) expect(await withModel(client, "insights", async m => m.id)).toBe(next);
  expect(needsVerification(client, "insights", next)).toBe(false);
  expect(await markVerified(client, "insights", next)).toBe(0);
  // Un PDF dañado (400 invalid_request_error) con el reemplazo ya verificado.
  await expect(withModel(client, "insights", async () => { throw invalid; })).rejects.toBe(invalid);
  await Promise.all(incompatibleChecks);
  expect(await db.aiModelEvent.count({ where: { scope: scopeFor(client), kind: "incompatible" } })).toBe(0);
  expect(mail).not.toHaveBeenCalled();
});

it("M1: el estado incompatible se limpia con la primera respuesta correcta y una selección nueva puede volver a avisar", async () => {
  const { client } = fake(() => [next]);
  await resolveUses(client, ["insights"], { force: true });
  const scope = scopeFor(client);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const first = await selectionOf(client, "insights");
    expect(first.effective).toBe(next);
    await expect(withModel(client, "insights", async () => { throw invalid; })).rejects.toBe(invalid);
    await Promise.all(incompatibleChecks);
    expect(await db.aiModelEvent.count({ where: { scope, kind: "incompatible" } })).toBe(1);
    // Primera respuesta correcta: verificado; otro 400 ya no avisa.
    expect(await withModel(client, "insights", async m => m.id)).toBe(next);
    await Promise.all(incompatibleChecks);
    expect(await selectionOf(client, "insights")).toMatchObject({ verified: true, changedAt: first.changedAt });
    await expect(withModel(client, "insights", async () => { throw invalid; })).rejects.toBe(invalid);
    await Promise.all(incompatibleChecks);
    expect(await db.aiModelEvent.count({ where: { scope, kind: "incompatible" } })).toBe(1);
    // Cambia el preferido: selección nueva (el mismo reemplazo, otra época),
    // sin verificar; su 400 sí avisa.
    vi.stubEnv("ANTHROPIC_INSIGHTS_MODEL", "claude-sonnet-4-5");
    await resolveUses(client, ["insights"], { force: true });
    const second = await selectionOf(client, "insights");
    expect(second).toMatchObject({ preferred: "claude-sonnet-4-5", effective: next });
    expect(second.verified).toBeUndefined();
    await expect(withModel(client, "insights", async () => { throw invalid; })).rejects.toBe(invalid);
    await Promise.all(incompatibleChecks);
    expect(await db.aiModelEvent.count({ where: { scope, kind: "incompatible" } })).toBe(2);
  } finally {
    vi.unstubAllEnvs();
    log.mockRestore();
  }
});

it("M1: muchas respuestas correctas a la vez, en dos procesos, verifican con una sola escritura", async () => {
  const { client } = fake(() => [next]);
  await resolveUses(client, ["insights"]);
  vi.resetModules();
  const other = await import("../src/lib/ai/models/store");
  await other.resolveUses(client, ["insights"]); // memoria propia del otro proceso
  expect(needsVerification(client, "insights", next)).toBe(true);
  expect(other.needsVerification(client, "insights", next)).toBe(true);
  const changed = await Promise.all([
    ...Array.from({ length: 6 }, () => markVerified(client, "insights", next)),
    ...Array.from({ length: 6 }, () => other.markVerified(client, "insights", next)),
  ]);
  // Cada proceso lo intenta como mucho una vez; sólo una fila cambia.
  expect(changed.reduce((a, b) => a + b, 0)).toBe(1);
  expect(changed.filter(n => n === 0)).toHaveLength(11);
  expect(await selectionOf(client, "insights")).toMatchObject({ verified: true });
  // Y por la ruta real: doce respuestas correctas simultáneas dejan el uso verificado.
  const { client: second } = fake(() => [next]);
  await resolveUses(second, ["insights"]);
  const answers = await Promise.all(Array.from({ length: 12 }, () => withModel(second, "insights", async m => m.id)));
  expect(answers).toEqual(Array(12).fill(next));
  await Promise.all(incompatibleChecks);
  expect(await selectionOf(second, "insights")).toMatchObject({ verified: true });
});

it.each(["whatsapp", "judge", "whatsappSummary"] as const)(
  "%s: un 400 que refleja el chat no guarda ni reenvía su texto", async usage => {
    const replacement = usage === "whatsapp" ? "claude-opus-5-6" : "claude-haiku-5-6";
    const { client } = fake(() => [replacement]);
    await resolveUses(client, [usage]);
    mail.mockClear();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const marker = "contenido confidencial de prueba";
      const reflected = { status: 400, error: { error: { type: "invalid_request_error", message: marker } } };
      await expect(withModel(client, usage, async () => { throw reflected; })).rejects.toBe(reflected);
      await Promise.all(incompatibleChecks);
      const event = await db.aiModelEvent.findFirstOrThrow({ where: { scope: scopeFor(client), usage, kind: "incompatible" } });
      expect(mail).toHaveBeenCalledOnce();
      expect(JSON.stringify([event, mail.mock.calls, log.mock.calls])).not.toContain(marker);
    } finally {
      log.mockRestore();
    }
  });
