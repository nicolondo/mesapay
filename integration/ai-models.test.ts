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
  const list = vi.fn(async function* (): AsyncGenerator<{ id: string; created_at: string; max_tokens: number | null; capabilities?: typeof capabilities | null }> {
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
  // Una lista sin la familia ya no es una caída (falsa alarma a las 24 h con
  // una llave sin acceso a esa familia): se publica, el uso queda sin
  // confirmar y conserva el reemplazo vigente, sin subir a Opus.
  await resolveUses(client, ["insights"], { force: true });
  expect(await db.aiModelCatalog.findUnique({ where: { scope } })).toMatchObject({ failedSince: null });
  expect((await resolveModel(client, "insights")).id).toBe(next);
  expect(await db.aiModelEvent.count({ where: { scope } })).toBe(1);
  ids.splice(0, ids.length, old);
  await resolveUses(client, ["insights"], { force: true });
  expect((await resolveModel(client, "insights")).id).toBe(old);
  expect(await db.aiModelEvent.count({ where: { scope } })).toBe(1);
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

const mail = vi.hoisted(() => vi.fn<(message: { idempotencyKey?: string; text?: string }) => Promise<boolean>>(async () => true));
// Otras pruebas dejan avisos en segundo plano (`void notify`) que pueden
// llegar cuando ya existe el administrador de esta: contar sólo los propios.
const sentFor = (...ids: string[]) => mail.mock.calls.filter(([m]) => ids.some(id => m.idempotencyKey === "ai-model-" + id));
vi.mock("../src/lib/mailer", async importOriginal => ({
  ...await importOriginal<typeof import("../src/lib/mailer")>(), sendEmail: mail,
}));
it("un aviso por transición incluso con dos revisiones y un reenvío diario", async () => {
  const { deliverAlerts } = await import("../src/lib/ai/models/notify");
  const email = randomUUID() + "@example.invalid";
  const admin = await db.user.create({ data: { email, passwordHash: "!", role: "platform_admin" } });
  try {
    mail.mockClear();
    const { client, list } = fake([next]);
    await Promise.all([resolveUses(client, ["insights"]), resolveUses(client, ["insights"])]);
    const event = await db.aiModelEvent.findFirstOrThrow({ where: { scope: scopeFor(client) } });
    expect(event.sentAt).not.toBeNull();
    await deliverAlerts([event.id]);
    expect(sentFor(event.id)).toHaveLength(1);
    mail.mockResolvedValueOnce(false);
    list.mockImplementationOnce(async function* () {
      yield { id: "claude-haiku-4-5", created_at: "2026-11-01", max_tokens: 64000, capabilities };
    });
    await resolveUses(client, ["judge"], { force: true });
    const pending = await db.aiModelEvent.findFirstOrThrow({ where: { scope: scopeFor(client), usage: "judge" } });
    expect(pending.sentAt).toBeNull();
    await db.aiModelEvent.update({ where: { id: pending.id }, data: { claimedAt: new Date(0) } });
    await Promise.all([deliverAlerts([pending.id]), deliverAlerts([pending.id])]);
    expect(sentFor(event.id, pending.id)).toHaveLength(3);
    expect(sentFor(pending.id).at(-1)?.[0].text).toContain("evaluación de WhatsApp");
  } finally {
    await db.user.delete({ where: { id: admin.id } });
  }
});

const capabilities = {
  image_input: { supported: true }, pdf_input: { supported: true }, structured_outputs: { supported: true },
  effort: { supported: true, low: { supported: true }, medium: { supported: true }, high: { supported: true } },
};
const preferred = { documents: "claude-haiku-4-5", insights: old, whatsapp: "claude-opus-5-5", judge: "claude-haiku-5-5" } as const;

it.each([true, false])("R1 preserva los modelos de las cuatro familias de uso con metadatos disponibles=%s", async known => {
  const { client, list } = fake([]);
  list.mockImplementation(async function* () {
    for (const id of Object.values(preferred)) yield {
      id, created_at: "2026-10-10", max_tokens: known ? 64000 : null, capabilities: known ? capabilities : null,
    };
  });
  for (const use of Object.keys(preferred) as (keyof typeof preferred)[]) {
    expect((await resolveModel(client, use)).id).toBe(preferred[use]);
  }
  expect(await db.aiModelEvent.count({ where: { scope: scopeFor(client) } })).toBe(0);
});

it.each(["offline", "empty", "partial"])("R3/R4 el catálogo %s no impide enviar ni inventa una retirada", async mode => {
  const { withModel } = await import("../src/lib/ai/models/retry");
  const { client, list } = fake(mode === "partial" ? ["claude-opus-5-5"] : []);
  if (mode === "offline") list.mockImplementation(async function* () { yield* []; throw new Error("offline"); });
  const send = vi.fn(async (model: { id: string }) => model.id);
  for (let n = 0; n < 2; n++) expect(await withModel(client, "insights", send)).toBe(old);
  expect(send).toHaveBeenCalledTimes(2);
  expect(list).toHaveBeenCalledOnce();
  expect(await db.aiModelEvent.count({ where: { scope: scopeFor(client) } })).toBe(0);
});

it("R5 seis peticiones y una lectura independiente avanzan con el catálogo bloqueado", async () => {
  const { client, list } = fake([old]);
  await resolveUses(client, ["insights"]);
  const scope = scopeFor(client);
  await db.aiModelCatalog.update({ where: { scope }, data: { checkedAt: new Date(Date.now() - REFRESH_MS - 100) } });
  let release!: () => void;
  const blocked = new Promise<void>(done => { release = done; });
  list.mockClear().mockImplementation(async function* () {
    await blocked;
    yield* [];
    throw new Error("timeout");
  });
  const requests = Promise.all(Array.from({ length: 6 }, () => resolveModel(client, "insights")));
  try {
    await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
    const completed = Promise.all([requests, db.user.count()]);
    // El proveedor sigue sin contestar. El margen de 1 s incluye el arranque de Prisma en CI.
    await expect(Promise.race([completed, new Promise(resolve => setTimeout(resolve, 1000, null))]))
      .resolves.toEqual([Array(6).fill(expect.objectContaining({ id: old })), expect.any(Number)]);
  } finally {
    release();
    await requests;
  }
  await vi.waitFor(async () => {
    const row = await db.aiModelCatalog.findUniqueOrThrow({ where: { scope } });
    expect(row.failedSince).toBeInstanceOf(Date);
  });
  vi.resetModules();
  const other = await import("../src/lib/ai/models/store");
  expect((await other.resolveModel(client, "insights")).id).toBe(old);
  expect(list).toHaveBeenCalledOnce();
});

it("R6 el fallo de refresco conserva el 404 del mensaje", async () => {
  const { withModel } = await import("../src/lib/ai/models/retry");
  const { client, list } = fake([old, next]);
  await resolveUses(client, ["insights"]);
  list.mockImplementation(async function* () { yield* []; throw new Error("catalog down"); });
  const err = { status: 404, error: { type: "not_found_error", message: "model: " + old } };
  const send = vi.fn().mockRejectedValue(err);
  await expect(withModel(client, "insights", send)).rejects.toBe(err);
  expect(send).toHaveBeenCalledOnce();
});

it("avisa en el idioma del administrador una vez por caída de más de un día y rearma al recuperarse", async () => {
  const admin = await db.user.create({ data: {
    email: randomUUID() + "@example.invalid", emailLocale: "pt", passwordHash: "!", role: "platform_admin",
    createdAt: new Date(0),
  } });
  const { client, list } = fake([old]);
  const scope = scopeFor(client);
  const check = () => resolveUses(client, ["insights"], { force: true });
  const fail = async () => {
    list.mockImplementationOnce(async function* () { yield* []; throw new Error("private"); });
    await expect(check()).rejects.toThrow("private");
  };
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    mail.mockClear();
    await fail();
    expect(mail).not.toHaveBeenCalled();
    for (const count of [1, 2]) {
      await db.aiModelCatalog.update({ where: { scope }, data: { failedSince: new Date(Date.now() - 23.5 * 3_600_000) } });
      await fail();
      await fail();
      expect(mail).toHaveBeenCalledTimes(count);
      expect(mail).toHaveBeenLastCalledWith(expect.objectContaining({
        to: admin.email, text: expect.stringContaining("há cerca de um dia"),
      }));
      expect(await db.aiModelEvent.count({ where: { scope, usage: "catalog" } })).toBe(count);
      await check();
      expect(await db.aiModelCatalog.findUnique({ where: { scope } })).toMatchObject({ failedSince: null, alertedAt: null });
      await fail();
    }
    expect(log).toHaveBeenCalledWith("ai_model_catalog_check_failed");
    expect(JSON.stringify(log.mock.calls)).not.toContain("private");
  } finally {
    log.mockRestore();
    await db.user.delete({ where: { id: admin.id } });
  }
});
