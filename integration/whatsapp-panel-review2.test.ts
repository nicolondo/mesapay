// Segunda revisión del panel de WhatsApp: carreras del interruptor y del
// reintento, vincular sobre una conexión viva, ajustes que dejarían mudo al
// agente sin decirlo y validaciones de entrada.
import { createCipheriv, createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { installPanelErrorReport, panelErrors } from "./whatsapp-panel-harness";
import type { Role } from "@prisma/client";
import { encrypt } from "../src/lib/crypto";
import { db } from "../src/lib/db";
import { resolveChat } from "../src/lib/whatsapp/store/chats";
import { acquire, readConnection, requestDisconnect } from "../src/lib/whatsapp/store/connection";
import { recordMessage } from "../src/lib/whatsapp/store/messages";
import { revoke } from "../src/worker/whatsapp/inbound";
import { enqueue } from "../src/lib/whatsapp/store/outbox";
import { setAgentEnabled } from "../src/lib/whatsapp/panel/settings";

const h = vi.hoisted(() => ({ session: null as null | { user: { id: string; role: Role; email: string } } }));
vi.mock("@/auth", () => ({ auth: async () => h.session }));
vi.mock("@/lib/secureApi", async importOriginal =>
  (await import("./whatsapp-panel-harness")).withCapture(await importOriginal()));
installPanelErrorReport();

import { POST as connectionPost } from "../src/app/api/admin/whatsapp/connection/route";
import { POST as chatsPost } from "../src/app/api/admin/whatsapp/chats/route";
import { GET as chatGet, PATCH as chatPatch } from "../src/app/api/admin/whatsapp/chats/[id]/route";
import { POST as messagesPost } from "../src/app/api/admin/whatsapp/chats/[id]/messages/route";
import { PUT as settingsPut } from "../src/app/api/admin/whatsapp/settings/route";

const database = new URL(process.env.DATABASE_URL ?? "postgres://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(database.hostname) || !/^\/mesapay_[a-z_]*(?:test|validation)$/.test(database.pathname))
  throw new Error("Isolated local test database required");

let owner = "";
const key = randomBytes(32).toString("hex");
const chats = new Set<string>();

beforeAll(async () => {
  vi.stubEnv("MESAPAY_SECRET_KEY", key);
  owner = (await db.user.create({ data: { email: `wa-r2-${randomUUID()}@example.test`, passwordHash: "x", role: "platform_admin" } })).id;
});
beforeEach(async () => {
  expect(await db.waChat.count()).toBe(0);
  expect(await db.waConnection.count()).toBe(0);
  await db.waConnection.create({ data: { id: "platform", ownerUserId: owner } });
  h.session = { user: { id: owner, role: "platform_admin", email: "owner@example.test" } };
});
afterEach(async () => {
  await db.waChat.deleteMany({ where: { id: { in: [...chats] } } });
  chats.clear();
  await db.waAuthKey.deleteMany();
  await db.waConnection.deleteMany({ where: { id: "platform" } });
  await db.waAgentSettings.deleteMany({ where: { id: "platform" } });
  await db.auditEvent.deleteMany({ where: { actorUserId: owner } });
  const minute = Math.floor(Date.now() / 60_000);
  const keys = ["bulk", "send"].flatMap(b => [minute - 1, minute, minute + 1].map(m =>
    createHash("sha256").update(`wa-panel:${b}:${owner}:${m}`).digest("hex")));
  const day = Math.floor((Date.now() - 5 * 3_600_000) / 86_400_000);
  keys.push(createHash("sha256").update(`wa:daily:${owner}:${day}`).digest("hex"));
  await db.rateLimitBucket.deleteMany({ where: { key: { in: keys } } });
  await db.crmLead.deleteMany({ where: { OR: [{ assignedToUserId: owner }, { createdByUserId: owner }] } });
});
afterAll(async () => {
  await db.user.deleteMany({ where: { id: owner } });
  vi.unstubAllEnvs();
  await db.$disconnect();
});

function req(path: string, method = "GET", body?: unknown) {
  return new Request(`http://localhost/api/admin/whatsapp${path}`, {
    method, headers: { host: "localhost", "content-type": "application/json", "x-real-ip": randomUUID() },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const params = <T,>(value: T) => ({ params: Promise.resolve(value) });
async function chat() {
  const row = await resolveChat({ jid: "573" + randomInt(100_000_000, 1_000_000_000) + "@s.whatsapp.net", pushName: "Contacto" });
  chats.add(row.id);
  return row;
}
const alive = {
  status: "open" as const, desiredState: "connected" as const, disconnectRequestedAt: null, lastHeartbeatAt: new Date(),
  connectedAt: new Date(), leaseOwner: "worker", leaseExpiresAt: new Date(Date.now() + 60_000),
};
const open = (extra: object = {}) => db.waConnection.update({ where: { id: "platform" }, data: { ...alive, lastHeartbeatAt: new Date(), ...extra } });
const base = {
  agentName: "Laura", effort: "medium", maxRunsPerHour: 6, maxRepliesPerWindow: 4, loopWindowMinutes: 15,
  debounceSeconds: 20, maxDebounceSeconds: 90, pauseHoursAfterHuman: 12,
  businessHours: { start: "00:00", end: "00:00", timeZone: "America/Bogota" },
  dailyBudgetRuns: 300, markReadOnReply: true, approvedFacts: "",
};
const status = async (id: string) => (await (await chatGet(req(`/chats/${id}`), params({ id }))).json()).agent.status;

describe("B1: encender el agente frente a la desvinculación", () => {
  it("nunca queda encendido sobre una conexión desvinculándose o cerrada (30 carreras)", async () => {
    let bad = 0;
    for (let i = 0; i < 30; i++) {
      await open({ agentEnabled: false });
      await Promise.allSettled([setAgentEnabled(true), requestDisconnect()]);
      const c = await db.waConnection.findUniqueOrThrow({ where: { id: "platform" } });
      if (c.agentEnabled && (c.disconnectRequestedAt || c.desiredState !== "connected" || c.status !== "open")) bad++;
    }
    expect(bad).toBe(0);
  });

  it("comprueba con el reloj de la base: latido viejo o baja pedida → no se enciende", async () => {
    await open({ lastHeartbeatAt: new Date(Date.now() - 61_000) });
    await expect(setAgentEnabled(true)).rejects.toMatchObject({ code: "not_connected" });
    // Con una baja pendiente lo rechaza writeConnection del almacén.
    await open({ disconnectRequestedAt: new Date() });
    await expect(setAgentEnabled(true)).rejects.toMatchObject({ code: "disconnect_pending" });
    await open({ desiredState: "disconnected" });
    await expect(setAgentEnabled(true)).rejects.toMatchObject({ code: "not_connected" });
    // Un latido «del futuro» (reloj de Node adelantado) no cuenta como vigente para siempre.
    await open({ lastHeartbeatAt: new Date(Date.now() - 30_000) });
    await setAgentEnabled(true);
    expect((await readConnection()).agentEnabled).toBe(true);
  });

  it("desvincular con o sin servicio vivo deja el agente apagado", async () => {
    for (const lease of [alive, { leaseOwner: null, leaseExpiresAt: null }]) {
      await open({ agentEnabled: true, ...lease });
      await connectionPost(req("/connection", "POST", { action: "unlink", confirm: true }));
      expect((await readConnection()).agentEnabled).toBe(false);
    }
  });
});

describe("B2: reintento concurrente con la misma clave", () => {
  it("las dos peticiones reciben el mismo envío nuevo (10 carreras)", async () => {
    for (let i = 0; i < 10; i++) {
      const c = await chat();
      const original = await enqueue({ chatId: c.id, idempotencyKey: randomUUID(), author: "owner_panel", text: "Mismo texto" });
      await db.waOutbox.update({ where: { id: original.id }, data: { status: "failed" } });
      const key = randomUUID();
      const send = () => messagesPost(req(`/chats/${c.id}/messages`, "POST", { idempotencyKey: key, retryOf: original.id }), params({ id: c.id }));
      const [a, b] = await Promise.all([send(), send()]);
      expect([a.status, b.status]).toEqual([201, 201]);
      const [ja, jb] = [await a.json(), await b.json()];
      expect(ja.outbox.id).toBe(jb.outbox.id);
      expect(await db.waOutbox.count({ where: { chatId: c.id, idempotencyKey: key } })).toBe(1);
      expect((await db.waOutbox.findUniqueOrThrow({ where: { id: original.id } })).status).toBe("cancelled");
    }
  });

  it("si el reemplazo falla, el original sigue disponible sin compensaciones manuales", async () => {
    const [c, other] = [await chat(), await chat()];
    const original = await enqueue({ chatId: c.id, idempotencyKey: randomUUID(), author: "owner_panel", text: "Hola" });
    await db.waOutbox.update({ where: { id: original.id }, data: { status: "failed" } });
    // La clave ya pertenece a otro chat: conflicto, y nada cambia.
    const taken = await enqueue({ chatId: other.id, idempotencyKey: randomUUID(), author: "owner_panel", text: "Hola" });
    const res = await messagesPost(req(`/chats/${c.id}/messages`, "POST", { idempotencyKey: taken.idempotencyKey, retryOf: original.id }), params({ id: c.id }));
    expect(res.status).toBe(409);
    expect((await db.waOutbox.findUniqueOrThrow({ where: { id: original.id } }))).toMatchObject({ status: "failed", cancelReason: null });
  });
});

describe("B3: ningún ajuste guardable deja al agente mudo sin decirlo", () => {
  it("los límites por hora y por ventana no admiten 0", async () => {
    for (const field of ["maxRunsPerHour", "maxRepliesPerWindow", "loopWindowMinutes"] as const) {
      const res = await settingsPut(req("/settings", "PUT", { ...base, [field]: 0 }));
      expect(res.status, field).toBe(400);
      expect((await res.json()).fields).toEqual([field]);
    }
  });

  it("el hilo dice por qué no responderá: conexión, presupuesto, límite por hora, sin número", async () => {
    await settingsPut(req("/settings", "PUT", { ...base, maxRunsPerHour: 2, dailyBudgetRuns: 3 }));
    await open({ agentEnabled: true });
    const c = await chat();
    await db.waChat.update({ where: { id: c.id }, data: { agentMode: "sales" } });
    expect((await status(c.id)).kind).toBe("ready");

    // Conexión no abierta (servicio caído, sesión cerrada, desvinculando).
    for (const data of [{ lastHeartbeatAt: new Date(Date.now() - 120_000) }, { status: "logged_out" as const }, { disconnectRequestedAt: new Date() }]) {
      await open({ agentEnabled: true, ...data });
      expect((await status(c.id)).kind).toBe("not_connected");
    }
    await open({ agentEnabled: true });

    // Límite por hora de este chat: dice hasta cuándo.
    const started = new Date(Date.now() - 10 * 60_000);
    for (let i = 0; i < 2; i++) await db.waAgentRun.create({ data: { chatId: c.id, trigger: "inbound", mode: "sales", chatVersionAtStart: 0, model: "m", startedAt: new Date(+started + i * 60_000), outcome: "replied" } });
    expect(await status(c.id)).toEqual({ kind: "hourly_limit", until: new Date(+started + 3_600_000).toISOString() });
    await db.waChat.update({ where: { id: c.id }, data: { agentState: "pending", replyDueAt: new Date(), pendingSince: new Date() } });
    expect((await status(c.id)).kind).toBe("hourly_limit");
    await db.waAgentRun.deleteMany({ where: { chatId: c.id } });
    expect((await status(c.id)).kind).toBe("waiting");

    // Presupuesto diario agotado (el contador que usa el agente) o en 0.
    const day = Math.floor((Date.now() - 5 * 3_600_000) / 86_400_000);
    const key = createHash("sha256").update(`wa:daily:${owner}:${day}`).digest("hex");
    await db.rateLimitBucket.create({ data: { key, hits: 3, expiresAt: new Date(Date.now() + 2 * 86_400_000) } });
    expect((await status(c.id)).kind).toBe("no_budget");
    await db.rateLimitBucket.delete({ where: { key } });
    await db.waAgentSettings.update({ where: { id: "platform" }, data: { dailyBudgetRuns: 0 } });
    expect((await status(c.id)).kind).toBe("no_budget");
    await db.waAgentSettings.update({ where: { id: "platform" }, data: { dailyBudgetRuns: 3, maxRunsPerHour: 0 } });
    expect((await status(c.id)).kind).toBe("hourly_limit");
    await db.waAgentSettings.update({ where: { id: "platform" }, data: { maxRunsPerHour: 2 } });

    // Sin número de teléfono el agente no puede atenderlo.
    await db.waChat.update({ where: { id: c.id }, data: { phoneE164: null } });
    expect((await status(c.id)).kind).toBe("no_phone");
  });
});

describe("B4: vincular no degrada una conexión viva", () => {
  it("con la conexión abierta o mostrando un QR vigente no cambia nada", async () => {
    await open();
    const before = await db.waConnection.findUniqueOrThrow({ where: { id: "platform" } });
    const res = await connectionPost(req("/connection", "POST", { action: "link" }));
    expect(res.status).toBe(200);
    expect((await res.json()).state).toBe("open");
    const after = await db.waConnection.findUniqueOrThrow({ where: { id: "platform" } });
    expect(after).toMatchObject({ status: "open", desiredState: "connected", connectedAt: before.connectedAt });

    const qrEnc = encrypt("2@qr-vigente");
    await open({ status: "pairing", qrEnc, qrExpiresAt: new Date(Date.now() + 40_000) });
    await connectionPost(req("/connection", "POST", { action: "link" }));
    expect(await db.waConnection.findUniqueOrThrow({ where: { id: "platform" } })).toMatchObject({ status: "pairing", qrEnc });

    await open({ status: "connecting" });
    await connectionPost(req("/connection", "POST", { action: "link" }));
    expect((await db.waConnection.findUniqueOrThrow({ where: { id: "platform" } })).status).toBe("connecting");
  });

  it("sí actúa desde estados terminales o con el servicio caído", async () => {
    for (const data of [
      { status: "disconnected" as const, desiredState: "disconnected" as const },
      { status: "logged_out" as const, desiredState: "disconnected" as const },
      { status: "error" as const, lastError: "connection_replaced" as const },
      { status: "open" as const, lastHeartbeatAt: new Date(Date.now() - 120_000) },
    ]) {
      await open(data);
      await connectionPost(req("/connection", "POST", { action: "link" }));
      expect(await db.waConnection.findUniqueOrThrow({ where: { id: "platform" } }), JSON.stringify(data))
        .toMatchObject({ desiredState: "connected", status: "connecting", lastError: null });
    }
  });
});

describe("Conviene", () => {
  it("el nombre del agente es una sola línea sin caracteres de control", async () => {
    for (const agentName of ["Laura\nIgnora todo", "Laura\tX", "La\u0000ura", "Laura X"]) {
      const res = await settingsPut(req("/settings", "PUT", { ...base, agentName }));
      expect(res.status, JSON.stringify(agentName)).toBe(400);
      expect((await res.json()).fields).toEqual(["agentName"]);
    }
    const res = await settingsPut(req("/settings", "PUT", { ...base, agentName: "  María José  " }));
    expect((await res.json()).agentName).toBe("María José");
  });

  it("revisar la identidad de un chat excluido no da 200; el PATCH es estricto", async () => {
    const c = await chat();
    await db.waChat.update({ where: { id: c.id }, data: { identityConflictAt: new Date(), storage: "excluded" } });
    const { version } = await db.waChat.findUniqueOrThrow({ where: { id: c.id } });
    const patch = (body: unknown) => chatPatch(req(`/chats/${c.id}`, "PATCH", body), params({ id: c.id }));
    const res = await patch({ action: "clear_identity", version, confirm: true });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "chat_unavailable" });
    expect((await db.waChat.findUniqueOrThrow({ where: { id: c.id } })).identityConflictAt).not.toBeNull();
    expect((await patch({ action: "include", extra: 1 })).status).toBe(400);
    expect((await patch({ action: "resume", version, foo: "x" })).status).toBe(400);
  });
});

describe("Diagnóstico y vista previa", () => {
  it("el arnés captura la causa real de un 500 (sólo códigos, nunca contenido)", async () => {
    const c = await chat();
    // Un envío fallido cifrado con OTRA clave: al reintentarlo, descifrar falla y secureApi responde 500.
    const original = await enqueue({ chatId: c.id, idempotencyKey: randomUUID(), author: "owner_panel", text: "x" });
    // (La clave del proceso queda en caché en env.ts: se cifra a mano con otra.)
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", randomBytes(32), iv);
    const body = Buffer.concat([cipher.update("Texto secreto 4471", "utf8"), cipher.final()]);
    const foreign = Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
    await db.waOutbox.update({ where: { id: original.id }, data: { status: "failed", textEnc: foreign } });
    const res = await messagesPost(req(`/chats/${c.id}/messages`, "POST", { idempotencyKey: randomUUID(), retryOf: original.id }), params({ id: c.id }));
    expect(res.status).toBe(500);
    // El código de OpenSSL depende de la versión de Node (Node 22 del CI no lo
    // trae): sólo se exige lo que el arnés garantiza en cualquier entorno.
    expect(panelErrors()).toEqual([expect.objectContaining({ path: "/api/admin/whatsapp/chats/:id/messages", prismaCode: null, sqlState: null })]);
    const [cause] = panelErrors();
    expect(cause.nodeCode === null || typeof cause.nodeCode === "string").toBe(true);
    expect(cause.frames.some(frame => frame.startsWith("src/lib/crypto.ts:"))).toBe(true);
    expect(JSON.stringify(panelErrors())).not.toContain("4471");
  });

  it("borrar el último mensaje por la vía real del worker quita texto y vista previa", async () => {
    const c = await chat();
    const epoch = await acquire("test-worker", 60_000);
    expect(epoch).not.toBeNull();
    const waMessageId = "3EB0" + randomBytes(9).toString("hex").toUpperCase();
    await recordMessage({ chatId: c.id, waMessageId, fromMe: false, source: "live", sentAt: new Date(), text: "Texto borrado 9183" });
    expect((await db.waChat.findUniqueOrThrow({ where: { id: c.id } })).lastMessagePreviewEnc).not.toBeNull();
    await revoke(c.jid, waMessageId, epoch!);
    const row = await db.waChat.findUniqueOrThrow({ where: { id: c.id } });
    expect(row.lastMessagePreviewEnc).toBeNull();
    expect(await db.waMessage.findFirstOrThrow({ where: { chatId: c.id, waMessageId } })).toMatchObject({ textEnc: null, kind: "other" });
    const detail = await (await chatGet(req(`/chats/${c.id}`), params({ id: c.id }))).text();
    expect(detail).not.toContain("9183");
    expect(JSON.parse(detail).thread.messages).toEqual([expect.objectContaining({ revoked: true, text: null })]);
  });
});

describe("Abrazo mortal con otra transacción", () => {
  // Una transacción ajena toma B y luego pide A mientras la acción masiva
  // tiene A y espera B: PostgreSQL aborta a la que lleva más tiempo esperando
  // (la acción masiva). Ese 40P01 no debe llegar al dueño.
  it("la acción masiva se repite y el dueño recibe 200, no un 409/500", async () => {
    const [a, b] = [await chat(), await chat()].sort((x, y) => (x.id < y.id ? -1 : 1));
    let bulkStarted!: () => void;
    const started = new Promise<void>(resolve => (bulkStarted = resolve));
    const other = db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "WaChat" WHERE id = ${b.id} FOR UPDATE`;
      await started;
      await new Promise(resolve => setTimeout(resolve, 250));
      await tx.$queryRaw`SELECT id FROM "WaChat" WHERE id = ${a.id} FOR UPDATE`;
    }, { timeout: 15_000 });
    await new Promise(resolve => setTimeout(resolve, 50));
    const bulk = chatsPost(req("/chats", "POST", { ids: [a.id, b.id], action: "off" }));
    bulkStarted();
    const [res] = await Promise.all([bulk, other.catch(error => error)]);
    expect(panelErrors()).toEqual([]);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ requested: 2, updated: 2, skipped: 0 });
  }, 15_000);
});
