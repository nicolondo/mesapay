// Panel de WhatsApp con el agente (T5): interruptor global, revisión de
// identidad, exclusión masiva atómica, acuses, mensajes eliminados, estado y uso.
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { installPanelErrorReport } from "./whatsapp-panel-harness";
import type { Role } from "@prisma/client";
import { db } from "../src/lib/db";
import { resolveChat } from "../src/lib/whatsapp/store/chats";
import { recordMessage } from "../src/lib/whatsapp/store/messages";
import { enqueue } from "../src/lib/whatsapp/store/outbox";

const h = vi.hoisted(() => ({ session: null as null | { user: { id: string; role: Role; email: string } } }));
vi.mock("@/auth", () => ({ auth: async () => h.session }));
vi.mock("@/lib/secureApi", async importOriginal =>
  (await import("./whatsapp-panel-harness")).withCapture(await importOriginal()));
installPanelErrorReport();

import { POST as agentPost } from "../src/app/api/admin/whatsapp/agent/route";
import { POST as chatsPost } from "../src/app/api/admin/whatsapp/chats/route";
import { GET as chatGet, PATCH as chatPatch } from "../src/app/api/admin/whatsapp/chats/[id]/route";
import { GET as messagesGet } from "../src/app/api/admin/whatsapp/chats/[id]/messages/route";
import { GET as settingsGet } from "../src/app/api/admin/whatsapp/settings/route";

const database = new URL(process.env.DATABASE_URL ?? "postgres://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(database.hostname) || !/^\/mesapay_[a-z_]*(?:test|validation)$/.test(database.pathname))
  throw new Error("Isolated local test database required");

const users: Record<"owner" | "admin2", string> = { owner: "", admin2: "" };
const chats = new Set<string>();

beforeAll(async () => {
  vi.stubEnv("MESAPAY_SECRET_KEY", randomBytes(32).toString("hex"));
  for (const key of ["owner", "admin2"] as const) {
    users[key] = (await db.user.create({ data: { email: `wa-agent-${key}-${randomUUID()}@example.test`, passwordHash: "x", role: "platform_admin" } })).id;
  }
});
beforeEach(async () => {
  expect(await db.waChat.count()).toBe(0);
  expect(await db.waConnection.count()).toBe(0);
  await db.waConnection.create({ data: { id: "platform", ownerUserId: users.owner } });
  as("owner");
});
afterEach(async () => {
  await db.waChat.deleteMany({ where: { id: { in: [...chats] } } });
  chats.clear();
  await db.waConnection.deleteMany({ where: { id: "platform" } });
  await db.waAgentSettings.deleteMany({ where: { id: "platform" } });
  await db.auditEvent.deleteMany({ where: { actorUserId: { in: Object.values(users) } } });
  const minute = Math.floor(Date.now() / 60_000);
  const keys = ["bulk", "send"].flatMap(b => [minute - 1, minute, minute + 1].map(m =>
    createHash("sha256").update(`wa-panel:${b}:${users.owner}:${m}`).digest("hex")));
  await db.rateLimitBucket.deleteMany({ where: { key: { in: keys } } });
  const mine = Object.values(users);
  await db.crmLead.deleteMany({ where: { OR: [{ assignedToUserId: { in: mine } }, { createdByUserId: { in: mine } }] } });
});
afterAll(async () => {
  await db.user.deleteMany({ where: { id: { in: Object.values(users) } } });
  vi.unstubAllEnvs();
  await db.$disconnect();
});

function as(who: "owner" | "admin2") {
  h.session = { user: { id: users[who], role: "platform_admin", email: `${who}@example.test` } };
}
function req(path: string, method = "GET", body?: unknown) {
  return new Request(`http://localhost/api/admin/whatsapp${path}`, {
    method, headers: { host: "localhost", "content-type": "application/json", "x-real-ip": randomUUID() },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const params = <T,>(value: T) => ({ params: Promise.resolve(value) });
const number = () => "573" + randomInt(100_000_000, 1_000_000_000) + "@s.whatsapp.net";
async function chat(name = "Contacto") {
  const row = await resolveChat({ jid: number(), pushName: name });
  chats.add(row.id);
  return row;
}
const open = () => db.waConnection.update({ where: { id: "platform" }, data: {
  status: "open", desiredState: "connected", lastHeartbeatAt: new Date(), connectedAt: new Date(),
} });
const toggle = (body: unknown) => agentPost(req("/agent", "POST", body));

describe("interruptor global del agente", () => {
  it("sólo el dueño, con conexión abierta y confirmación; apagar cancela lo pendiente del agente", async () => {
    as("admin2");
    expect((await toggle({ enabled: true, confirm: true })).status).toBe(403);
    as("owner");

    expect(await (await toggle({ enabled: true, confirm: true })).json()).toEqual({ error: "not_connected" });
    await open();
    expect((await toggle({ enabled: true })).status).toBe(400);
    const on = await toggle({ enabled: true, confirm: true });
    expect(on.headers.get("cache-control")).toContain("no-store");
    expect((await on.json()).agentEnabled).toBe(true);
    expect((await db.waConnection.findUniqueOrThrow({ where: { id: "platform" } })).agentEnabled).toBe(true);

    // Trabajo pendiente del agente y del dueño en un chat con el agente encendido.
    const c = await chat();
    await db.waChat.update({ where: { id: c.id }, data: { agentMode: "sales", agentState: "pending", replyDueAt: new Date(Date.now() + 60_000), pendingSince: new Date() } });
    const agentOut = await enqueue({ chatId: c.id, idempotencyKey: randomUUID(), author: "agent", text: "respuesta" });
    const ownerOut = await enqueue({ chatId: c.id, idempotencyKey: randomUUID(), author: "owner_panel", text: "mío" });

    const off = await (await toggle({ enabled: false })).json();
    expect(off.agentEnabled).toBe(false);
    expect((await db.waOutbox.findUniqueOrThrow({ where: { id: agentOut.id } })).status).toBe("cancelled");
    expect((await db.waOutbox.findUniqueOrThrow({ where: { id: ownerOut.id } })).status).toBe("queued");
    expect(await db.waChat.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({ replyDueAt: null, pendingSince: null });
    const kinds = (await db.auditEvent.findMany({ where: { actorUserId: users.owner }, orderBy: { occurredAt: "asc" } })).map(e => e.kind);
    expect(kinds).toEqual(["whatsapp.agent.enable", "whatsapp.agent.disable"]);
  });
});

describe("conflicto de identidad", () => {
  it("se marca como revisado con confirmación y la versión vigente", async () => {
    const c = await chat();
    await db.waChat.update({ where: { id: c.id }, data: { identityConflictAt: new Date() } });
    const { version } = await db.waChat.findUniqueOrThrow({ where: { id: c.id } });
    const patch = (body: unknown) => chatPatch(req(`/chats/${c.id}`, "PATCH", body), params({ id: c.id }));
    expect((await patch({ action: "clear_identity", version })).status).toBe(400);
    expect(await (await patch({ action: "clear_identity", version: version + 3, confirm: true })).json()).toEqual({ error: "version_conflict" });
    const res = await (await patch({ action: "clear_identity", version, confirm: true })).json();
    expect(res.chat).toMatchObject({ identityConflictAt: null });
    expect(res.chat.badges).not.toContain("identity");
    expect((await patch({ action: "clear_identity", version: version + 1, confirm: true })).status).toBe(400);
    expect((await db.auditEvent.findMany({ where: { kind: "whatsapp.chat.identity_reviewed", actorUserId: users.owner } }))).toHaveLength(1);
  });
});

describe("exclusión masiva atómica", () => {
  it("excluye todo el bloque en una transacción y purga el contenido", async () => {
    const list = [await chat("A"), await chat("B"), await chat("C")];
    for (const c of list) await recordMessage({ chatId: c.id, waMessageId: randomUUID(), fromMe: false, source: "live", sentAt: new Date(), text: "privado" });
    const result = await (await chatsPost(req("/chats", "POST", { ids: [...list.map(c => c.id), "no-existe"], action: "exclude" }))).json();
    expect(result).toEqual({ requested: 4, updated: 3, skipped: 1 });
    for (const c of list) expect((await db.waChat.findUniqueOrThrow({ where: { id: c.id } })).storage).toBe("excluded");
    expect(await db.waMessage.count({ where: { chatId: { in: list.map(c => c.id) } } })).toBe(0);
    // Repetir no cambia nada: ya están excluidos.
    expect(await (await chatsPost(req("/chats", "POST", { ids: list.map(c => c.id), action: "exclude" }))).json()).toEqual({ requested: 3, updated: 0, skipped: 3 });
  });
});

describe("hilo", () => {
  it("un acuse que llega por otro chat se registra en el hilo del envío y deja de estar pendiente", async () => {
    const [a, b] = [await chat("A"), await chat("B")];
    const out = await enqueue({ chatId: a.id, idempotencyKey: randomUUID(), author: "owner_panel", text: "Hola desde el panel" });
    await db.waOutbox.update({ where: { id: out.id }, data: { status: "sending", attempts: 1 } });
    await recordMessage({ chatId: b.id, waMessageId: out.waMessageId, fromMe: true, sentAt: new Date(), source: "live", text: null });
    const threadA = await (await messagesGet(req(`/chats/${a.id}/messages`), params({ id: a.id }))).json();
    expect(threadA.pending).toEqual([]);
    expect(threadA.messages).toEqual([expect.objectContaining({ author: "owner_panel", text: "Hola desde el panel", revoked: false })]);
    const threadB = await (await messagesGet(req(`/chats/${b.id}/messages`), params({ id: b.id }))).json();
    expect(threadB.messages).toEqual([]);
  });

  it("un mensaje eliminado por el contacto se muestra sin contenido", async () => {
    const c = await chat();
    const recorded = await recordMessage({ chatId: c.id, waMessageId: randomUUID(), fromMe: false, source: "live", sentAt: new Date(), text: "texto que se borró" });
    await db.waMessage.update({ where: { id: recorded!.message.id }, data: { revokedAt: new Date() } });
    const thread = await (await messagesGet(req(`/chats/${c.id}/messages`), params({ id: c.id }))).json();
    expect(thread.messages).toEqual([expect.objectContaining({ revoked: true, text: null })]);
    expect(JSON.stringify(thread)).not.toContain("texto que se borró");
  });

  it("muestra el estado real del agente y un resumen de su actividad, sin tokens", async () => {
    await open();
    await db.waConnection.update({ where: { id: "platform" }, data: { agentEnabled: true } });
    const c = await chat();
    const due = new Date(Date.now() + 30_000);
    await db.waChat.update({ where: { id: c.id }, data: { agentMode: "support", agentState: "pending", replyDueAt: due, pendingSince: new Date() } });
    const run = await db.waAgentRun.create({ data: { chatId: c.id, trigger: "inbound", mode: "support", chatVersionAtStart: 1, model: "m", inputTokens: 7_654_321, outcome: "replied", finishedAt: new Date() } });
    await recordMessage({ chatId: c.id, waMessageId: randomUUID(), fromMe: true, author: "agent", agentRunId: run.id, source: "live", sentAt: new Date(), text: "Te cuento cómo funciona el QR" });
    const detail = await (await chatGet(req(`/chats/${c.id}`), params({ id: c.id }))).json();
    expect(detail.agent.status.kind).toMatch(/^(waiting|paused|ready)$/);
    expect(detail.agent.lastRun).toMatchObject({ outcome: "replied" });
    expect(detail.agent.lastReply).toEqual({ at: expect.any(String) });
    expect(JSON.stringify(detail.agent)).not.toContain("Te cuento");
    // Sin tokens: ni el nombre del campo ni su valor (un número que no puede salir en una fecha).
    expect(JSON.stringify(detail.agent)).not.toMatch(/token|7654321/i);

    await db.waChat.update({ where: { id: c.id }, data: { agentState: "escalated", escalationCode: "pricing" } });
    expect((await (await chatGet(req(`/chats/${c.id}`), params({ id: c.id }))).json()).agent.status).toEqual({ kind: "escalated", code: "pricing" });
    await db.waConnection.update({ where: { id: "platform" }, data: { agentEnabled: false } });
    expect((await (await chatGet(req(`/chats/${c.id}`), params({ id: c.id }))).json()).agent.status).toEqual({ kind: "global_off" });
  });
});

describe("uso del agente", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("cuenta respuestas y escalados de hoy y de los últimos 7 días", async () => {
    // 00:02 en Bogotá: una respuesta a medianoche y un escalado aún en diciembre.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-01T05:02:00Z") });
    const c = await chat();
    const run = (startedAt: Date, outcome: "replied" | "escalated" | "budget") =>
      db.waAgentRun.create({ data: { chatId: c.id, trigger: "inbound", mode: "sales", chatVersionAtStart: 0, model: "m", startedAt, outcome } });
    const now = Date.now();
    await run(new Date(now - 60_000), "replied");
    await run(new Date(now - 120_000), "replied");
    await run(new Date(now - 180_000), "escalated");
    await run(new Date(now - 180_000), "budget");
    await run(new Date(now - 3 * 86_400_000), "replied");
    await run(new Date(now - 20 * 86_400_000), "replied");
    const settings = await (await settingsGet(req("/settings"))).json();
    expect(settings.usage.week).toEqual({ replies: 3, escalations: 1 });
    expect(settings.usage.today).toEqual({ replies: 2, escalations: 0 });
    expect(settings).toMatchObject({ agentAvailable: true, dailyBudgetRuns: 300, effort: "medium", markReadOnReply: true });
  });
});
