import { randomUUID } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { afterAll, expect, it, vi } from "vitest";
import { db } from "../src/lib/db";
import { REFRESH_MS, resolveModel, resolveUses, scopeFor } from "../src/lib/ai/models/store";

const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["127.0.0.1", "localhost"].includes(url.hostname) || !/^\/mesapay_.*(?:validation|test)$/.test(url.pathname)) {
  throw new Error("Isolated local database required");
}
const scopes: string[] = [];
const old = "claude-sonnet-5-5", next = "claude-sonnet-6-0";
function fake(ids: string[]) {
  const list = vi.fn(async function* () {
    for (const id of ids) yield { id, created_at: "2026-12-10", max_tokens: 64000 };
  });
  const client = { apiKey: randomUUID(), models: { list } } as unknown as Anthropic;
  scopes.push(scopeFor(client));
  return { client, list };
}
afterAll(async () => {
  await db.aiModelEvent.deleteMany({ where: { scope: { in: scopes } } });
  await db.aiModelCatalog.deleteMany({ where: { scope: { in: scopes } } });
  await db.$disconnect();
});

it("serializa la carga, persiste entre procesos y separa credenciales", async () => {
  const { client, list } = fake([old, next]);
  const calls = Array.from({ length: 5 }, () => resolveModel(client, "insights"));
  expect((await Promise.all(calls)).map(m => m.id)).toEqual(Array(5).fill(old));
  expect(list).toHaveBeenCalledOnce();
  const row = await db.aiModelCatalog.findUniqueOrThrow({ where: { scope: scopeFor(client) } });
  expect(JSON.stringify(row)).not.toContain(client.apiKey);
  vi.resetModules();
  const fresh = await import("../src/lib/ai/models/store");
  expect((await fresh.resolveModel(client, "insights")).id).toBe(old);
  expect(list).toHaveBeenCalledOnce();
  expect((await resolveModel(fake([next]).client, "insights")).id).toBe(next);
  await db.aiModelCatalog.update({ where: { scope: row.scope }, data: { checkedAt: new Date(Date.now() - REFRESH_MS - 1) } });
  await resolveModel(client, "insights");
  expect(list).toHaveBeenCalledTimes(2);
});
it("conserva el reemplazo, registra las transiciones una vez y no cruza de familia", async () => {
  const ids = [next];
  const { client } = fake(ids);
  const scope = scopeFor(client);
  await resolveUses(client, ["insights"]);
  ids.push("claude-sonnet-7-0");
  await resolveUses(client, ["insights"], { force: true });
  expect((await resolveModel(client, "insights")).id).toBe(next);
  expect(await db.aiModelEvent.count({ where: { scope } })).toBe(1);
  ids.splice(0, ids.length, "claude-opus-6");
  await resolveUses(client, ["insights"], { force: true });
  await expect(resolveModel(client, "insights")).rejects.toThrow("no_compatible_model");
  expect(await db.aiModelEvent.count({ where: { scope } })).toBe(2);
});

it("reemplaza tras 404 aun con una lista atrasada y persiste para el siguiente mensaje", async () => {
  const { withModel } = await import("../src/lib/ai/models/retry");
  const { client, list } = fake([old, next]);
  const send = vi.fn(async (model: { id: string }) => {
    if (model.id === old) throw { status: 404, error: { error: { type: "not_found_error", message: "model: " + old } } };
    return model.id;
  });
  expect(await withModel(client, "insights", send)).toBe(next);
  expect(await withModel(client, "insights", send)).toBe(next);
  expect(send.mock.calls.map(([m]) => m.id)).toEqual([old, next, next]);
  expect(list).toHaveBeenCalledTimes(2);
  const row = await db.aiModelCatalog.findUniqueOrThrow({ where: { scope: scopeFor(client) } });
  expect(row.selections).toMatchObject({ insights: { effective: next } });
});

const mail = vi.hoisted(() => vi.fn(async () => true));
vi.mock("../src/lib/mailer", async importOriginal => ({
  ...await importOriginal<typeof import("../src/lib/mailer")>(), sendEmail: mail,
}));
it("un aviso por transición incluso con dos revisiones y un reenvío diario", async () => {
  const { deliverAlerts } = await import("../src/lib/ai/models/notify");
  const email = randomUUID() + "@example.invalid";
  const admin = await db.user.create({ data: { email, passwordHash: "!", role: "platform_admin" } });
  try {
    mail.mockClear();
    const { client } = fake([next]);
    await Promise.all([resolveUses(client, ["insights"]), resolveUses(client, ["insights"])]);
    const event = await db.aiModelEvent.findFirstOrThrow({ where: { scope: scopeFor(client) } });
    expect(event.sentAt).not.toBeNull();
    await deliverAlerts([event.id]);
    expect(mail).toHaveBeenCalledOnce();
    expect(mail).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: "ai-model-" + event.id }));
    mail.mockResolvedValueOnce(false);
    await resolveUses(client, ["judge"]);
    const pending = await db.aiModelEvent.findFirstOrThrow({ where: { scope: scopeFor(client), usage: "judge" } });
    expect(pending.sentAt).toBeNull();
    await db.aiModelEvent.update({ where: { id: pending.id }, data: { claimedAt: new Date(0) } });
    await Promise.all([deliverAlerts([pending.id]), deliverAlerts([pending.id])]);
    expect(mail).toHaveBeenCalledTimes(3);
    expect(mail).toHaveBeenLastCalledWith(expect.objectContaining({ text: expect.stringContaining("evaluación de WhatsApp") }));
  } finally {
    await db.user.delete({ where: { id: admin.id } });
  }
});
