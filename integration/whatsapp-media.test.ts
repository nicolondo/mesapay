// Notas de voz, audios e imágenes: referencia al recibir (en vivo e
// historial), cola de descargas del worker, borrado con el chat o el
// mensaje, y la ruta del panel que sirve el archivo. Transporte falso con
// mensajes con la forma real de Baileys 7.2.2; sin llamadas a WhatsApp.
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Role } from "@prisma/client";
import type { WAMessage } from "baileys";
import { installPanelErrorReport } from "./whatsapp-panel-harness";

const h = vi.hoisted(() => ({ session: null as null | { user: { id: string; role: Role; email: string } } }));
vi.mock("@/auth", () => ({ auth: async () => h.session }));
vi.mock("@/lib/secureApi", async importOriginal =>
  (await import("./whatsapp-panel-harness")).withCapture(await importOriginal()));
installPanelErrorReport();

import { decryptBytes } from "../src/lib/crypto";
import { db } from "../src/lib/db";
import { projectMessage } from "../src/lib/whatsapp/baileysTransport";
import { FakeTransport } from "../src/lib/whatsapp/fakeTransport";
import { threadPage } from "../src/lib/whatsapp/panel/thread";
import { excludeChat, resolveChat } from "../src/lib/whatsapp/store/chats";
import { readConnection, requestDisconnect } from "../src/lib/whatsapp/store/connection";
import { recordMessage } from "../src/lib/whatsapp/store/messages";
import type { WireMessage } from "../src/lib/whatsapp/transport";
import { MEDIA_ATTEMPTS, downloadNextMedia } from "../src/worker/whatsapp/media";
import { attachMedia } from "../src/lib/whatsapp/store/media";
import { storeTransaction } from "../src/lib/whatsapp/store/retry";
import { MEDIA_REUPLOADS_PER_HOUR } from "../src/lib/whatsapp/media";
import { WhatsAppWorker } from "../src/worker/whatsapp/worker";
import { GET as mediaGet, POST as mediaPost } from "../src/app/api/admin/whatsapp/chats/[id]/messages/[messageId]/media/route";
import { PATCH as chatPatch } from "../src/app/api/admin/whatsapp/chats/[id]/route";
import { POST as chatsPost } from "../src/app/api/admin/whatsapp/chats/route";
import { GET as settingsGet } from "../src/app/api/admin/whatsapp/settings/route";

const database = new URL(process.env.DATABASE_URL ?? "postgres://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(database.hostname) || !/^\/mesapay_[a-z_]*(?:test|validation)$/.test(database.pathname))
  throw new Error("Isolated local test database required");

const users: Record<"owner" | "admin2" | "comercial" | "operator" | "restaurant", string> =
  { owner: "", admin2: "", comercial: "", operator: "", restaurant: "" };
const ROLES: Record<keyof typeof users, Role> =
  { owner: "platform_admin", admin2: "platform_admin", comercial: "comercial", operator: "operator", restaurant: "group_admin" };
const jids: string[] = [];
const workers: WhatsAppWorker[] = [];
const sockets: FakeTransport[] = [];
// Archivos "en los servidores de WhatsApp", compartidos por todos los sockets.
const servers = new Map<string, Buffer | "gone" | "fail">();
const socket = () => sockets[sockets.length - 1];

function as(who: keyof typeof users | null) {
  h.session = who ? { user: { id: users[who], role: ROLES[who], email: `${who}@example.test` } } : null;
}
function jid() {
  const value = "573" + randomInt(100_000_000, 1_000_000_000) + "@s.whatsapp.net";
  jids.push(value);
  return value;
}
function makeWorker() {
  const worker = new WhatsAppWorker(async () => {
    const transport = new FakeTransport();
    transport.media = servers;
    sockets.push(transport);
    return transport;
  });
  workers.push(worker);
  return worker;
}
async function boot() {
  const worker = makeWorker();
  expect(await worker.start()).toBe(true);
  await worker.control();
  await socket().emit({ type: "open" });
  return { worker, epoch: (await readConnection()).leaseEpoch };
}

// Un mensaje con la forma que entrega Baileys, proyectado por el adaptador real.
function upload(path: string, data: Buffer | "gone" | "fail") {
  servers.set(path, data);
  return path;
}
function waMessage(to: string, kind: "audio" | "image", path: string, extra: Record<string, unknown> = {}, id = randomUUID()) {
  const content = {
    url: `https://mmg.whatsapp.net${path}`, directPath: path, mediaKey: randomBytes(32),
    fileSha256: randomBytes(32), fileEncSha256: randomBytes(32), fileLength: 4096,
    ...(kind === "audio" ? { mimetype: "audio/ogg; codecs=opus", seconds: 7, ptt: true } : { mimetype: "image/jpeg", caption: "la carta" }),
    ...extra,
  };
  const raw: WAMessage = {
    key: { remoteJid: to, id, fromMe: false }, pushName: "Ana",
    messageTimestamp: Math.floor(Date.now() / 1000) - 60,
    message: kind === "audio" ? { audioMessage: content } : { imageMessage: content },
  };
  const projected = projectMessage(raw as never);
  expect(projected?.media).toBeDefined();
  return projected!;
}
async function messageRow(message: WireMessage) {
  const chat = await db.waChat.findFirstOrThrow({ where: { OR: [{ jid: message.jid }, { pnJid: message.jid }] } });
  const row = await db.waMessage.findFirstOrThrow({ where: { chatId: chat.id, waMessageId: message.messageId } });
  return { chat, row, media: await db.waMedia.findUnique({ where: { messageId: row.id } }) };
}
// El worker espacia el historial (una descarga cada 6 s); en las pruebas cada
// llamada es un turno nuevo, salvo en la que prueba ese ritmo.
function pump(worker: WhatsAppWorker) {
  (worker as unknown as { historyAt: number }).historyAt = 0;
  return worker.media();
}
async function due() {
  await db.waMedia.updateMany({ data: { nextAttemptAt: new Date(Date.now() - 60_000) } });
}
const daysAgo = (message: WireMessage, days: number): WireMessage => ({ ...message, timestampMs: Date.now() - days * 86_400_000 });
function ask(chatId: string, messageId: string, body: unknown = { action: "download" }) {
  return mediaPost(new Request(`http://localhost/api/admin/whatsapp/chats/${chatId}/messages/${messageId}/media`, {
    method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", host: "localhost", "x-real-ip": randomUUID() },
  }), { params: Promise.resolve({ id: chatId, messageId }) });
}
function lidJid() {
  const value = randomInt(100_000_000_000, 999_999_999_999) + "@lid";
  jids.push(value);
  return value;
}
async function serve(chatId: string, messageId: string, headers: Record<string, string> = {}) {
  return mediaGet(new Request(`http://localhost/api/admin/whatsapp/chats/${chatId}/messages/${messageId}/media`, { headers }),
    { params: Promise.resolve({ id: chatId, messageId }) });
}

beforeAll(async () => {
  vi.stubEnv("MESAPAY_SECRET_KEY", randomBytes(32).toString("hex"));
  for (const key of Object.keys(users) as (keyof typeof users)[]) {
    users[key] = (await db.user.create({ data: { email: `wa-media-${key}-${randomUUID()}@example.test`, passwordHash: "x", role: ROLES[key] } })).id;
  }
});
beforeEach(async () => {
  expect(await db.waChat.count()).toBe(0);
  expect(await db.waConnection.count()).toBe(0);
  await db.waConnection.create({ data: { id: "platform", ownerUserId: users.owner, desiredState: "connected" } });
  servers.clear();
  as("owner");
});
afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.stop();
  sockets.length = 0;
  await db.waHistoryBatch.deleteMany({ where: { jid: { in: jids } } });
  await db.waChat.deleteMany({ where: { OR: [{ jid: { in: jids } }, { pnJid: { in: jids } }, { lidJid: { in: jids } }] } });
  jids.length = 0;
  await db.waConnection.deleteMany({ where: { id: "platform" } });
  await db.waAgentSettings.deleteMany({ where: { id: "platform" } });
});
afterAll(async () => {
  const mine = Object.values(users);
  await db.auditEvent.deleteMany({ where: { actorUserId: { in: mine } } });
  await db.crmLead.deleteMany({ where: { OR: [{ assignedToUserId: { in: mine } }, { createdByUserId: { in: mine } }] } });
  await db.user.deleteMany({ where: { id: { in: Object.values(users) } } });
  vi.unstubAllEnvs();
  await db.$disconnect();
});

describe("descarga en el worker", () => {
  it("una nota de voz en vivo queda pendiente, se descarga cifrada y se borra la referencia", async () => {
    const { worker } = await boot();
    const audio = randomBytes(3000);
    const message = waMessage(jid(), "audio", upload("/v/t62/voz.enc", audio), { fileLength: audio.length });
    await socket().emit({ type: "message", message });
    const before = await messageRow(message);
    expect(before.row.kind).toBe("audio");
    expect(before.media).toMatchObject({ status: "pending", mime: "audio/ogg", ptt: true, durationSeconds: 7, dataEnc: null });
    expect(before.media?.refEnc).toBeTruthy();
    // La referencia está cifrada: ni la clave ni la ruta van en claro.
    expect(before.media?.refEnc).not.toContain("/v/t62");
    const page = await threadPage(before.chat.id);
    expect(page.messages[0].media).toEqual({ state: "pending" });

    await pump(worker);
    const after = await messageRow(message);
    expect(after.media).toMatchObject({ status: "ready", error: null, refEnc: null, bytes: audio.length, attempts: 1 });
    expect(decryptBytes(after.media!.dataEnc!).equals(audio)).toBe(true);
    expect(Buffer.from(after.media!.dataEnc!).includes(audio.subarray(0, 64))).toBe(false);
    expect((await threadPage(before.chat.id)).messages[0].media).toEqual({ state: "ready", mime: "audio/ogg", ptt: true, durationSeconds: 7 });
    // Nada más que descargar.
    expect(await downloadNextMedia((await readConnection()).leaseEpoch, socket(), new AbortController().signal)).toBeNull();
    expect(socket().downloads).toEqual(["/v/t62/voz.enc"]);
  });

  it("una imagen del historial se importa con su referencia y su pie de foto", async () => {
    const { worker } = await boot();
    const image = randomBytes(5000);
    const message = waMessage(jid(), "image", upload("/v/t62/foto.enc", image));
    await socket().emit({ type: "history", messages: [message] });
    while (await worker.drain()) { /* importar */ }
    const { chat, row, media } = await messageRow(message);
    expect(row).toMatchObject({ kind: "image", source: "history" });
    expect(media).toMatchObject({ status: "pending", mime: "image/jpeg", ptt: false, durationSeconds: null });
    await pump(worker);
    expect((await db.waMedia.findUniqueOrThrow({ where: { messageId: row.id } })).status).toBe("ready");
    const page = await threadPage(chat.id);
    expect(page.messages[0]).toMatchObject({ kind: "image", text: "la carta", media: { state: "ready", mime: "image/jpeg" } });
  });

  it("reintenta errores transitorios con espera y se rinde tras el máximo", async () => {
    const { worker } = await boot();
    const message = waMessage(jid(), "audio", upload("/v/t62/inestable.enc", "fail"));
    await socket().emit({ type: "message", message });
    const start = Date.now();
    await pump(worker);
    let { media } = await messageRow(message);
    expect(media).toMatchObject({ status: "pending", attempts: 1, claimedAt: null });
    expect(+media!.nextAttemptAt).toBeGreaterThan(start + 20_000);
    // Sin vencer la espera no se vuelve a intentar.
    await pump(worker);
    expect(socket().downloads.length).toBe(1);
    for (let attempt = 2; attempt <= MEDIA_ATTEMPTS; attempt++) {
      await due();
      await pump(worker);
    }
    ({ media } = await messageRow(message));
    expect(media).toMatchObject({ status: "failed", error: "download_failed", refEnc: null, attempts: MEDIA_ATTEMPTS });
    expect(socket().downloads.length).toBe(MEDIA_ATTEMPTS);
    // Un error transitorio que luego se resuelve termina bien.
    const later = waMessage(jid(), "image", upload("/v/t62/luego.enc", "fail"));
    await socket().emit({ type: "message", message: later });
    await pump(worker);
    servers.set("/v/t62/luego.enc", randomBytes(100));
    await due();
    await pump(worker);
    expect((await messageRow(later)).media).toMatchObject({ status: "ready", attempts: 2 });
  });

  it("caducado en WhatsApp: pide una sola resubida; si el teléfono lo tiene, lo descarga", async () => {
    const { worker } = await boot();
    const gone = waMessage(jid(), "audio", upload("/v/t62/viejo.enc", "gone"));
    await socket().emit({ type: "message", message: gone });
    await pump(worker);
    expect((await messageRow(gone)).media).toMatchObject({ status: "failed", error: "expired", reuploadedAt: expect.any(Date), refEnc: null });
    expect(socket().reuploads).toEqual([{ messageId: gone.messageId, fromMe: false }]);

    const audio = randomBytes(800);
    const renewed = waMessage(jid(), "audio", upload("/v/t62/caducado.enc", "gone"));
    socket().reuploadTo = upload("/v/t62/resubido.enc", audio);
    await socket().emit({ type: "message", message: renewed });
    await pump(worker);
    const { media } = await messageRow(renewed);
    expect(media).toMatchObject({ status: "ready", reuploadedAt: expect.any(Date) });
    expect(decryptBytes(media!.dataEnc!).equals(audio)).toBe(true);
    expect(socket().reuploads.length).toBe(2);
    expect(socket().downloads.slice(-2)).toEqual(["/v/t62/caducado.enc", "/v/t62/resubido.enc"]);

    // Resubida concedida pero la ruta nueva falla de forma transitoria: se
    // guarda la ruta nueva y el reintento ya no pide otra resubida.
    const flaky = waMessage(jid(), "image", upload("/v/t62/otra.enc", "gone"));
    socket().reuploadTo = upload("/v/t62/otra-nueva.enc", "fail");
    await socket().emit({ type: "message", message: flaky });
    await pump(worker);
    expect((await messageRow(flaky)).media).toMatchObject({ status: "pending", reuploadedAt: expect.any(Date) });
    servers.set("/v/t62/otra-nueva.enc", randomBytes(10));
    await due();
    await pump(worker);
    expect((await messageRow(flaky)).media).toMatchObject({ status: "ready" });
    expect(socket().reuploads.length).toBe(3);
  });

  it("demasiado grande: sin descargarlo si se declara, o cortando la descarga", async () => {
    const { worker } = await boot();
    const declared = waMessage(jid(), "audio", upload("/v/t62/enorme.enc", randomBytes(10)), { fileLength: 17 * 1024 * 1024 });
    await socket().emit({ type: "message", message: declared });
    expect((await messageRow(declared)).media).toMatchObject({ status: "failed", error: "too_large", refEnc: null });
    const hidden = waMessage(jid(), "image", upload("/v/t62/grande.enc", randomBytes(8 * 1024 * 1024 + 1)), { fileLength: null });
    await socket().emit({ type: "message", message: hidden });
    await pump(worker);
    expect((await messageRow(hidden)).media).toMatchObject({ status: "failed", error: "too_large", dataEnc: null });
    expect(socket().downloads).toEqual(["/v/t62/grande.enc"]);
  });

  it("tipo no permitido con tamaño declarado fuera de INT4: bytes nulos sin savepoint", async () => {
    const { worker } = await boot();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const message = waMessage(jid(), "audio", upload("/v/t62/wav-huge.enc", randomBytes(10)), {
      mimetype: "audio/wav", fileLength: 3_000_000_000,
    });
    await socket().emit({ type: "message", message });
    expect((await messageRow(message)).media).toMatchObject({ status: "failed", error: "unsupported", refEnc: null, bytes: null });
    expect(warn).not.toHaveBeenCalledWith("wa:media_rejected");
    warn.mockRestore();
    await pump(worker);
    expect((await readConnection()).status).toBe("open");
  });

  it("un tipo no permitido no se descarga y la ruta responde 415", async () => {
    const { worker } = await boot();
    const message = waMessage(jid(), "audio", upload("/v/t62/wav.enc", randomBytes(10)), { mimetype: "audio/wav" });
    await socket().emit({ type: "message", message });
    const { chat, row, media } = await messageRow(message);
    expect(media).toMatchObject({ status: "failed", error: "unsupported", refEnc: null });
    await pump(worker);
    expect(socket().downloads).toEqual([]);
    expect((await threadPage(chat.id)).messages[0].media).toEqual({ state: "unavailable", reason: "unsupported" });
    const response = await serve(chat.id, row.id);
    expect(response.status).toBe(415);
    expect(response.headers.get("cache-control")).toContain("no-store");
  });

  it("la cola de descargas no frena la recepción ni el historial", async () => {
    const { worker } = await boot();
    let release!: () => void;
    socket().hold = new Promise(resolve => { release = resolve; });
    const slow = waMessage(jid(), "audio", upload("/v/t62/lento.enc", randomBytes(100)));
    await socket().emit({ type: "message", message: slow });
    const downloading = pump(worker);
    await vi.waitFor(() => expect(socket().downloads).toEqual(["/v/t62/lento.enc"]));
    // Mientras tanto llegan mensajes en vivo e historial y se guardan.
    const text: WireMessage = { jid: jid(), messageId: randomUUID(), fromMe: false, kind: "text", timestampMs: Date.now() - 1000, text: "hola" };
    await socket().emit({ type: "message", message: text });
    const image = waMessage(text.jid, "image", upload("/v/t62/hist.enc", randomBytes(10)));
    await socket().emit({ type: "history", messages: [image] });
    while (await worker.drain()) { /* importar */ }
    expect((await messageRow(text)).row.kind).toBe("text");
    expect((await messageRow(image)).media?.status).toBe("pending");
    expect((await messageRow(slow)).media?.status).toBe("pending");
    release();
    await downloading;
    expect((await messageRow(slow)).media?.status).toBe("ready");
  });

  it("un reinicio a mitad de descarga no duplica ni deja la fila bloqueada", async () => {
    const first = await boot();
    let release!: () => void;
    socket().hold = new Promise(resolve => { release = resolve; });
    const audio = randomBytes(1200);
    const message = waMessage(jid(), "audio", upload("/v/t62/reinicio.enc", audio));
    await socket().emit({ type: "message", message });
    const downloading = pump(first.worker);
    await vi.waitFor(() => expect(socket().downloads.length).toBe(1));
    expect((await messageRow(message)).media).toMatchObject({ status: "pending", attempts: 1 });
    expect((await messageRow(message)).media?.claimedAt).not.toBeNull();
    // El proceso se detiene con la descarga en vuelo.
    await first.worker.stop();
    const second = await boot();
    expect(second.epoch).toBeGreaterThan(first.epoch);
    expect((await messageRow(message)).media?.claimedAt).toBeNull();
    await pump(second.worker);
    const ready = await messageRow(message);
    expect(ready.media).toMatchObject({ status: "ready", attempts: 2 });
    // El proceso anterior termina tarde: no puede sobrescribir nada.
    release();
    await downloading.catch(() => {});
    const final = await messageRow(message);
    expect(final.media).toMatchObject({ status: "ready", attempts: 2 });
    expect(decryptBytes(final.media!.dataEnc!).equals(audio)).toBe(true);
    expect(await db.waMedia.count({ where: { messageId: final.row.id } })).toBe(1);
  });
});

describe("borrado y revinculación", () => {
  it("eliminar el mensaje para todos borra el archivo; antes de descargarlo, también la referencia", async () => {
    const { worker, epoch } = await boot();
    const ready = waMessage(jid(), "audio", upload("/v/t62/borrar.enc", randomBytes(50)));
    const pending = waMessage(ready.jid, "image", upload("/v/t62/borrar2.enc", randomBytes(50)));
    await socket().emit({ type: "message", message: ready });
    await pump(worker);
    await socket().emit({ type: "message", message: pending });
    const { chat, row } = await messageRow(ready);
    expect((await serve(chat.id, row.id)).status).toBe(200);
    await socket().emit({ type: "revoke", jid: ready.jid, messageId: ready.messageId });
    await socket().emit({ type: "revoke", jid: pending.jid, messageId: pending.messageId });
    expect(await db.waMedia.count({ where: { message: { chatId: chat.id } } })).toBe(0);
    expect((await serve(chat.id, row.id)).status).toBe(404);
    expect(await downloadNextMedia(epoch, socket(), new AbortController().signal)).toBeNull();
    expect((await threadPage(chat.id)).messages.every(m => m.revoked && !m.media)).toBe(true);
    // Repetir el mensaje (historial) no restaura el archivo de uno eliminado.
    await socket().emit({ type: "message", message: ready });
    expect(await db.waMedia.count({ where: { message: { chatId: chat.id } } })).toBe(0);
  });

  it("si la ruta ve un mensaje eliminado con archivo, lo borra y responde 404", async () => {
    const { worker } = await boot();
    const message = waMessage(jid(), "image", upload("/v/t62/x.enc", randomBytes(50)));
    await socket().emit({ type: "message", message });
    await pump(worker);
    const { chat, row } = await messageRow(message);
    await db.waMessage.update({ where: { id: row.id }, data: { revokedAt: new Date() } });
    expect((await serve(chat.id, row.id)).status).toBe(404);
    expect(await db.waMedia.count({ where: { messageId: row.id } })).toBe(0);
  });

  it("excluir el chat borra sus archivos y sus referencias pendientes", async () => {
    const { worker } = await boot();
    const kept = waMessage(jid(), "audio", upload("/v/t62/otro.enc", randomBytes(50)));
    const ready = waMessage(jid(), "audio", upload("/v/t62/a.enc", randomBytes(50)));
    const pending = waMessage(ready.jid, "image", upload("/v/t62/b.enc", randomBytes(50)));
    for (const message of [kept, ready]) await socket().emit({ type: "message", message });
    await pump(worker);
    await pump(worker);
    await socket().emit({ type: "message", message: pending });
    const { chat, row } = await messageRow(ready);
    expect(await db.waMedia.count({ where: { message: { chatId: chat.id } } })).toBe(2);
    await excludeChat(chat.id);
    expect(await db.waMedia.count({ where: { message: { chatId: chat.id } } })).toBe(0);
    expect((await serve(chat.id, row.id)).status).toBe(404);
    // Lo de otros chats no se toca, y nada vuelve a guardarse del excluido.
    expect((await messageRow(kept)).media?.status).toBe("ready");
    await socket().emit({ type: "message", message: { ...pending, messageId: randomUUID() } });
    expect(await db.waMedia.count({ where: { message: { chatId: chat.id } } })).toBe(0);
    expect(socket().downloads).toEqual(["/v/t62/otro.enc", "/v/t62/a.enc"]);
  });

  it("al revincular, el historial adjunta la referencia a mensajes importados sin ella", async () => {
    const { worker } = await boot();
    const contact = jid();
    const chat = await resolveChat({ jid: contact });
    // Importado antes de esta función: tipo sin referencia.
    const legacy = waMessage(contact, "audio", upload("/v/t62/antiguo.enc", randomBytes(70)));
    await recordMessage({ chatId: chat.id, waMessageId: legacy.messageId, fromMe: false, kind: "audio",
      sentAt: new Date(legacy.timestampMs), source: "history" });
    const row = await db.waMessage.findFirstOrThrow({ where: { chatId: chat.id } });
    expect((await threadPage(chat.id)).messages[0].media).toEqual({ state: "unavailable", reason: "legacy" });
    expect((await serve(chat.id, row.id)).status).toBe(404);

    // Nueva vinculación: WhatsApp vuelve a entregar el historial.
    await socket().emit({ type: "history", messages: [legacy] });
    while (await worker.drain()) { /* importar */ }
    expect(await db.waMessage.count({ where: { chatId: chat.id } })).toBe(1);
    expect((await db.waMedia.findUniqueOrThrow({ where: { messageId: row.id } })).status).toBe("pending");
    await pump(worker);
    expect((await threadPage(chat.id)).messages[0].media).toMatchObject({ state: "ready" });
    // Otra entrega idéntica no reinicia lo descargado.
    await socket().emit({ type: "history", messages: [legacy] });
    while (await worker.drain()) { /* importar */ }
    expect(await db.waMedia.findUniqueOrThrow({ where: { messageId: row.id } })).toMatchObject({ status: "ready", attempts: 1 });
    expect(socket().downloads).toEqual(["/v/t62/antiguo.enc"]);
  });

  it("un caducado se reintenta con la referencia nueva del historial; un tipo no permitido no", async () => {
    const { worker } = await boot();
    const contact = jid();
    const expired = waMessage(contact, "image", upload("/v/t62/viejo2.enc", "gone"));
    await socket().emit({ type: "message", message: expired });
    await pump(worker);
    expect((await messageRow(expired)).media).toMatchObject({ status: "failed", error: "expired" });
    const again = { ...expired, media: { ...expired.media!, directPath: upload("/v/t62/nuevo2.enc", randomBytes(30)) } };
    await socket().emit({ type: "history", messages: [again] });
    while (await worker.drain()) { /* importar */ }
    expect((await messageRow(expired)).media).toMatchObject({ status: "pending", attempts: 0, reuploadedAt: null });
    await pump(worker);
    expect((await messageRow(expired)).media?.status).toBe("ready");
  });
});

describe("ruta del archivo en el panel", () => {
  async function readyAudio() {
    const { worker } = await boot();
    const audio = randomBytes(1000);
    const message = waMessage(jid(), "audio", upload("/v/t62/ruta.enc", audio));
    await socket().emit({ type: "message", message });
    await pump(worker);
    const { chat, row } = await messageRow(message);
    return { audio, chat, row, worker };
  }

  it("200 con el archivo, tipo permitido, nosniff, nombre fijo y sin caché", async () => {
    const { audio, chat, row } = await readyAudio();
    const response = await serve(chat.id, row.id);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer()).equals(audio)).toBe(true);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "audio/ogg", "content-length": "1000", "accept-ranges": "bytes",
      "x-content-type-options": "nosniff", "content-disposition": 'inline; filename="audio.ogg"',
      "cache-control": "no-store, max-age=0",
    });
  });

  it("206 con Range (Safari/iOS) y 416 fuera de rango", async () => {
    const { audio, chat, row } = await readyAudio();
    const first = await serve(chat.id, row.id, { range: "bytes=0-1" });
    expect(first.status).toBe(206);
    expect(first.headers.get("content-range")).toBe("bytes 0-1/1000");
    expect(first.headers.get("content-length")).toBe("2");
    expect(Buffer.from(await first.arrayBuffer()).equals(audio.subarray(0, 2))).toBe(true);
    const tail = await serve(chat.id, row.id, { range: "bytes=900-" });
    expect(tail.status).toBe(206);
    expect(Buffer.from(await tail.arrayBuffer()).equals(audio.subarray(900))).toBe(true);
    expect(tail.headers.get("cache-control")).toContain("no-store");
    const out = await serve(chat.id, row.id, { range: "bytes=5000-" });
    expect(out.status).toBe(416);
    expect(out.headers.get("content-range")).toBe("bytes */1000");
  });

  it("403 para cualquier otro rol o sin sesión, sin pistas del archivo", async () => {
    const { chat, row } = await readyAudio();
    for (const who of ["admin2", "comercial", "operator", "restaurant", null] as const) {
      as(who);
      const response = await serve(chat.id, row.id);
      expect(response.status, String(who)).toBe(403);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.headers.get("cache-control")).toContain("no-store");
    }
  });

  it("404 si el mensaje es de otro chat, no existe, sigue pendiente o el chat está excluido", async () => {
    const { chat, row } = await readyAudio();
    const other = await resolveChat({ jid: jid() });
    expect((await serve(other.id, row.id)).status).toBe(404);
    expect((await serve(chat.id, "no-existe")).status).toBe(404);
    expect((await serve(chat.id, "x".repeat(65))).status).toBe(404);
    const pending = waMessage(chat.jid, "image", upload("/v/t62/pend.enc", randomBytes(5)));
    await socket().emit({ type: "message", message: pending });
    expect((await serve(chat.id, (await messageRow(pending)).row.id)).status).toBe(404);
    await db.waChat.update({ where: { id: chat.id }, data: { storage: "excluded" } });
    expect((await serve(chat.id, row.id)).status).toBe(404);
  });
});

describe("datos ajenos que no pueden tumbar el worker", () => {
  it("un tamaño declarado mayor que INT4 en vivo queda too_large y el worker sigue", async () => {
    const { worker } = await boot();
    const huge = waMessage(jid(), "audio", upload("/v/t62/3gb.enc", randomBytes(10)), { fileLength: 3_000_000_000 });
    await socket().emit({ type: "message", message: huge });
    expect((await messageRow(huge)).media).toMatchObject({ status: "failed", error: "too_large", bytes: null, refEnc: null });
    const next = waMessage(huge.jid, "image", upload("/v/t62/despues.enc", randomBytes(10)));
    await socket().emit({ type: "message", message: next });
    await pump(worker);
    expect((await messageRow(next)).media?.status).toBe("ready");
    expect((await readConnection()).status).toBe("open");
  });

  it("dentro de un lote de historial: el lote termina y guarda los demás mensajes", async () => {
    const { worker } = await boot();
    const contact = jid();
    const huge = waMessage(contact, "audio", upload("/v/t62/hist-3gb.enc", randomBytes(10)), { fileLength: 3_000_000_000, seconds: 2 ** 40 });
    const fine = waMessage(contact, "image", upload("/v/t62/hist-ok.enc", randomBytes(10)));
    const text: WireMessage = { jid: contact, messageId: randomUUID(), fromMe: false, kind: "text", timestampMs: Date.now() - 5000, text: "hola" };
    await socket().emit({ type: "history", messages: [huge, fine, text] });
    while (await worker.drain()) { /* importar */ }
    expect(await db.waHistoryBatch.count({ where: { jid: contact } })).toBe(0);
    expect((await readConnection()).failedBatchCount).toBe(0);
    expect((await messageRow(huge)).media).toMatchObject({ status: "failed", error: "too_large", bytes: null, durationSeconds: null });
    expect((await messageRow(fine)).media?.status).toBe("pending");
    expect((await messageRow(text)).row.kind).toBe("text");
  });

  it("un fallo de la base al guardar el adjunto se aísla: el mensaje se guarda y el medio queda unsupported", async () => {
    const chat = await resolveChat({ jid: jid() });
    const ref = waMessage(chat.jid, "audio", "/v/t62/nul.enc").media!;
    const saved = await storeTransaction(async tx => {
      const message = await tx.waMessage.create({ data: {
        chatId: chat.id, waMessageId: randomUUID(), fromMe: false, author: "contact", kind: "audio",
        sentAt: new Date(), source: "live",
      } });
      // Saltándose la validación: un NUL en texto hace fallar a PostgreSQL (22021).
      await attachMedia(tx, message, { ...ref, mimetype: "audio/ogg\u0000" });
      return message.id;
    });
    expect(await db.waMessage.count({ where: { id: saved } })).toBe(1);
    expect(await db.waMedia.findUnique({ where: { messageId: saved } })).toMatchObject({ status: "failed", error: "unsupported", refEnc: null });
  });
});

describe("prioridad de la cola, historial y descargas a pedido", () => {
  it("primero lo vivo (lo más reciente antes), luego lo pedido y por último el historial reciente", async () => {
    const { worker, epoch } = await boot();
    const contact = jid();
    const old = [3, 1, 2].map(day => daysAgo(waMessage(contact, "audio", upload(`/v/t62/h${day}.enc`, randomBytes(5))), day));
    const ancient = daysAgo(waMessage(contact, "image", upload("/v/t62/antiguo.enc", randomBytes(5))), 60);
    await socket().emit({ type: "history", messages: [...old, ancient] });
    while (await worker.drain()) { /* importar */ }
    const live1 = waMessage(contact, "audio", upload("/v/t62/vivo1.enc", randomBytes(5)));
    const live2 = { ...waMessage(contact, "audio", upload("/v/t62/vivo2.enc", randomBytes(5))), timestampMs: Date.now() };
    for (const message of [live1, live2]) await socket().emit({ type: "message", message });
    const { chat, row } = await messageRow(ancient);
    expect((await threadPage(chat.id)).messages.find(m => m.id === row.id)?.media).toEqual({ state: "on_demand", reason: "old" });
    expect((await ask(chat.id, row.id)).status).toBe(200);
    for (let i = 0; i < 6; i++) await downloadNextMedia(epoch, socket(), new AbortController().signal);
    expect(socket().downloads).toEqual(["/v/t62/vivo2.enc", "/v/t62/vivo1.enc", "/v/t62/antiguo.enc",
      "/v/t62/h1.enc", "/v/t62/h2.enc", "/v/t62/h3.enc"]);
  });

  it("el historial va más despacio: lo vivo no espera su turno", async () => {
    const { worker } = await boot();
    const contact = jid();
    const history = ["a", "b"].map(n => daysAgo(waMessage(contact, "audio", upload(`/v/t62/lento-${n}.enc`, randomBytes(5))), 1));
    await socket().emit({ type: "history", messages: history });
    while (await worker.drain()) { /* importar */ }
    await worker.media();
    await worker.media();
    expect(socket().downloads.length).toBe(1);
    const live = waMessage(contact, "image", upload("/v/t62/ya.enc", randomBytes(5)));
    await socket().emit({ type: "message", message: live });
    await worker.media();
    expect(socket().downloads.at(-1)).toBe("/v/t62/ya.enc");
  });

  it("historial caducado: nunca pide resubidas solo; a pedido sí, una vez", async () => {
    const { worker } = await boot();
    const contact = jid();
    const gone = Array.from({ length: 5 }, (_, i) => daysAgo(waMessage(contact, "audio", upload(`/v/t62/viejo-${i}.enc`, "gone")), 2));
    await socket().emit({ type: "history", messages: gone });
    while (await worker.drain()) { /* importar */ }
    for (let i = 0; i < 5; i++) await pump(worker);
    expect(socket().reuploads).toEqual([]);
    const { chat, row, media } = await messageRow(gone[0]);
    expect(media).toMatchObject({ status: "on_demand", error: "expired" });
    expect(media?.refEnc).toBeTruthy();
    expect((await threadPage(chat.id)).messages.find(m => m.id === row.id)?.media).toEqual({ state: "on_demand", reason: "expired" });
    socket().reuploadTo = upload("/v/t62/devuelto.enc", randomBytes(20));
    const response = await ask(chat.id, row.id);
    expect(await response.json()).toEqual({ media: { state: "pending" } });
    await pump(worker);
    expect(socket().reuploads).toEqual([{ messageId: gone[0].messageId, fromMe: false }]);
    expect((await messageRow(gone[0])).media).toMatchObject({ status: "ready", reuploadedAt: expect.any(Date) });
  });

  it("tope de resubidas por hora: lo vivo queda «inténtalo más tarde» sin llamar al teléfono", async () => {
    const { worker } = await boot();
    const contact = jid();
    for (let i = 0; i < MEDIA_REUPLOADS_PER_HOUR; i++) {
      const message = waMessage(contact, "image", upload(`/v/t62/tope-${i}.enc`, randomBytes(5)));
      await socket().emit({ type: "message", message });
      await db.waMedia.update({ where: { messageId: (await messageRow(message)).row.id }, data: { status: "ready", reuploadedAt: new Date() } });
    }
    const gone = waMessage(contact, "audio", upload("/v/t62/tope-gone.enc", "gone"));
    socket().reuploadTo = upload("/v/t62/tope-nuevo.enc", randomBytes(5));
    await socket().emit({ type: "message", message: gone });
    await pump(worker);
    expect(socket().reuploads).toEqual([]);
    const { chat, row, media } = await messageRow(gone);
    expect(media).toMatchObject({ status: "on_demand", error: "retry_later", reuploadedAt: null });
    expect((await threadPage(chat.id)).messages.find(m => m.id === row.id)?.media).toEqual({ state: "on_demand", reason: "retry_later" });
    // Pasada la hora, pedirlo de nuevo funciona.
    await db.waMedia.updateMany({ where: { reuploadedAt: { not: null } }, data: { reuploadedAt: new Date(Date.now() - 2 * 3600_000) } });
    expect((await ask(chat.id, row.id)).status).toBe(200);
    await pump(worker);
    expect(socket().reuploads.length).toBe(1);
    expect((await messageRow(gone)).media?.status).toBe("ready");
  });

  it("techo de almacenamiento: el historial pasa a pedido, lo vivo sigue y Ajustes lo avisa", async () => {
    const { worker } = await boot();
    const contact = jid();
    const filler = [waMessage(contact, "image", "/v/t62/f1.enc"), waMessage(contact, "image", "/v/t62/f2.enc")];
    for (const message of filler) {
      await socket().emit({ type: "message", message });
      await db.waMedia.update({ where: { messageId: (await messageRow(message)).row.id }, data: { status: "ready", bytes: 1_100_000_000 } });
    }
    const history = daysAgo(waMessage(contact, "audio", upload("/v/t62/techo-h.enc", randomBytes(5))), 1);
    await socket().emit({ type: "history", messages: [history] });
    while (await worker.drain()) { /* importar */ }
    const live = waMessage(contact, "audio", upload("/v/t62/techo-v.enc", randomBytes(5)));
    await socket().emit({ type: "message", message: live });
    await pump(worker);
    await pump(worker);
    expect(socket().downloads).toEqual(["/v/t62/techo-v.enc"]);
    expect((await messageRow(history)).media).toMatchObject({ status: "on_demand", error: null });
    const settings = await (await settingsGet(new Request("http://localhost/api/admin/whatsapp/settings"))).json();
    expect(settings.media).toMatchObject({ full: true, limitBytes: 2 * 1024 ** 3 });
    // A pedido sí se descarga aunque se haya alcanzado el techo.
    const { chat, row } = await messageRow(history);
    expect((await ask(chat.id, row.id)).status).toBe(200);
    await pump(worker);
    expect((await messageRow(history)).media?.status).toBe("ready");
  });

  it("pedir a mano: idempotente, Zod estricto, guardia común y 409 sin referencia", async () => {
    const { worker } = await boot();
    const contact = jid();
    const old = daysAgo(waMessage(contact, "image", upload("/v/t62/pedir.enc", randomBytes(5))), 45);
    await socket().emit({ type: "history", messages: [old] });
    while (await worker.drain()) { /* importar */ }
    const { chat, row } = await messageRow(old);
    for (const body of [{}, { action: "download", extra: 1 }, { action: "delete" }, null]) {
      expect((await ask(chat.id, row.id, body)).status, JSON.stringify(body)).toBe(400);
    }
    for (const who of ["admin2", "comercial", "operator", "restaurant", null] as const) {
      as(who);
      expect((await ask(chat.id, row.id)).status, String(who)).toBe(403);
    }
    as("owner");
    expect((await ask(chat.id, row.id)).status).toBe(200);
    const first = await db.waMedia.findUniqueOrThrow({ where: { messageId: row.id } });
    expect(first).toMatchObject({ status: "pending", lane: 1 });
    const again = await ask(chat.id, row.id);
    expect(again.status).toBe(200);
    expect(again.headers.get("cache-control")).toContain("no-store");
    expect(await db.waMedia.findUniqueOrThrow({ where: { messageId: row.id } })).toMatchObject({ status: "pending", lane: 1, requestedAt: first.requestedAt });
    await pump(worker);
    expect(await (await ask(chat.id, row.id)).json()).toMatchObject({ media: { state: "ready" } });
    const other = await resolveChat({ jid: jid() });
    expect((await ask(other.id, row.id)).status).toBe(404);
    // Sin referencia (importado antes de esta función): 409 con código estable.
    const legacy = await recordMessage({ chatId: chat.id, waMessageId: randomUUID(), fromMe: false, kind: "audio", sentAt: new Date(), source: "history" });
    const conflict = await ask(chat.id, legacy!.message.id);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: "media_unavailable" });
  });

  it("pedir a mano con la descarga ya reclamada no reinicia nextAttemptAt", async () => {
    const { worker } = await boot();
    const contact = jid();
    const old = daysAgo(waMessage(contact, "image", upload("/v/t62/recl.enc", randomBytes(5))), 45);
    await socket().emit({ type: "history", messages: [old] });
    while (await worker.drain()) { /* importar */ }
    const { chat, row } = await messageRow(old);
    as("owner");
    expect((await ask(chat.id, row.id)).status).toBe(200);
    let release!: () => void;
    socket().hold = new Promise<void>(resolve => { release = resolve; });
    const downloading = pump(worker);
    await vi.waitFor(async () => {
      expect((await db.waMedia.findUniqueOrThrow({ where: { messageId: row.id } })).claimedAt).not.toBeNull();
    });
    const before = await db.waMedia.findUniqueOrThrow({ where: { messageId: row.id } });
    expect((await ask(chat.id, row.id)).status).toBe(200);
    const after = await db.waMedia.findUniqueOrThrow({ where: { messageId: row.id } });
    expect(+after.nextAttemptAt).toBe(+before.nextAttemptAt);
    expect(after.claimedAt?.toISOString()).toBe(before.claimedAt?.toISOString());
    release();
    await downloading;
    await worker.stop();
  });
});

describe("fusión de alias y desvinculación", () => {
  it("al unir el LID con el número, el archivo ya descargado del duplicado se conserva", async () => {
    const { worker } = await boot();
    const pn = jid();
    const lid = lidJid();
    const waId = randomUUID();
    const onLid = waMessage(lid, "audio", upload("/v/t62/dup.enc", randomBytes(30)), {}, waId);
    await socket().emit({ type: "message", message: onLid });
    await pump(worker);
    const lidRow = await messageRow(onLid);
    expect(lidRow.media?.status).toBe("ready");
    const onPn = { ...onLid, jid: pn };
    servers.set("/v/t62/dup.enc", "fail");
    await socket().emit({ type: "message", message: onPn });
    expect((await messageRow(onPn)).media?.status).toBe("pending");
    await resolveChat({ jid: lid, altJid: pn });
    const merged = await db.waChat.findFirstOrThrow({ where: { pnJid: pn } });
    const rows = await db.waMessage.findMany({ where: { chatId: merged.id, waMessageId: waId }, include: { media: { select: { status: true, bytes: true } } } });
    expect(rows).toHaveLength(1);
    expect(rows[0].media).toEqual({ status: "ready", bytes: 30 });
  });

  it("desvincular sin worker activo marca pending y on_demand como unlinked", async () => {
    const { epoch } = await boot();
    const pending = waMessage(jid(), "image", upload("/v/t62/sin-worker.enc", randomBytes(5)));
    const onDemand = daysAgo(waMessage(pending.jid, "audio", upload("/v/t62/demand-off.enc", randomBytes(5))), 90);
    await socket().emit({ type: "message", message: pending });
    await socket().emit({ type: "history", messages: [onDemand] });
    while (await workers.at(-1)!.drain()) { /* importar */ }
    expect((await messageRow(pending)).media).toMatchObject({ status: "pending", refEnc: expect.any(String) });
    expect((await messageRow(onDemand)).media?.status).toBe("on_demand");
    await db.waConnection.update({ where: { id: "platform" }, data: { leaseExpiresAt: new Date(Date.now() - 60_000) } });
    expect(await requestDisconnect()).toBe("disconnected");
    expect((await messageRow(pending)).media).toMatchObject({ status: "failed", error: "unlinked", refEnc: null });
    expect((await messageRow(onDemand)).media).toMatchObject({ status: "failed", error: "unlinked", refEnc: null });
    expect((await readConnection()).leaseEpoch).toBe(epoch + 1);
  });

  it("desvincular descarta las referencias sin descargar; lo descargado se queda", async () => {
    const { worker } = await boot();
    const contact = jid();
    const ready = waMessage(contact, "audio", upload("/v/t62/queda.enc", randomBytes(5)));
    await socket().emit({ type: "message", message: ready });
    await pump(worker);
    const pending = waMessage(contact, "image", upload("/v/t62/sin-bajar.enc", randomBytes(5)));
    const old = daysAgo(waMessage(contact, "audio", upload("/v/t62/viejo-unlink.enc", randomBytes(5))), 90);
    await socket().emit({ type: "message", message: pending });
    await socket().emit({ type: "history", messages: [old] });
    while (await worker.drain()) { /* importar */ }
    await db.waConnection.update({ where: { id: "platform" }, data: { desiredState: "disconnected", disconnectRequestedAt: new Date() } });
    await worker.control();
    expect(socket().logouts).toBe(1);
    expect((await messageRow(ready)).media?.status).toBe("ready");
    for (const message of [pending, old]) {
      expect((await messageRow(message)).media).toMatchObject({ status: "failed", error: "unlinked", refEnc: null });
    }
    const { chat, row } = await messageRow(pending);
    expect((await threadPage(chat.id)).messages.find(m => m.id === row.id)?.media).toEqual({ state: "unavailable", reason: "unlinked" });
    expect((await ask(chat.id, row.id)).status).toBe(409);
  });
});

describe("chat sin número (el agente no puede atenderlo)", () => {
  function patch(chatId: string, body: unknown) {
    return chatPatch(new Request(`http://localhost/api/admin/whatsapp/chats/${chatId}`, {
      method: "PATCH", body: JSON.stringify(body), headers: { "content-type": "application/json", host: "localhost", "x-real-ip": randomUUID() },
    }), { params: Promise.resolve({ id: chatId }) });
  }
  it("no se puede pasar a Venta/Soporte ni uno a uno ni en masa; Apagado sí", async () => {
    const lidOnly = await resolveChat({ jid: lidJid() });
    expect(lidOnly.phoneE164).toBeNull();
    for (const mode of ["sales", "support"]) {
      const response = await patch(lidOnly.id, { action: "mode", version: lidOnly.version, mode });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "no_phone" });
    }
    expect((await patch(lidOnly.id, { action: "mode", version: lidOnly.version, mode: "off" })).status).toBe(200);
    const withPhone = await resolveChat({ jid: jid() });
    const fresh = await db.waChat.findUniqueOrThrow({ where: { id: lidOnly.id } });
    const bulk = await chatsPost(new Request("http://localhost/api/admin/whatsapp/chats", {
      method: "POST", body: JSON.stringify({ ids: [fresh.id, withPhone.id], action: "support" }),
      headers: { "content-type": "application/json", host: "localhost", "x-real-ip": randomUUID() },
    }));
    expect(bulk.status).toBe(200);
    expect(await bulk.json()).toMatchObject({ requested: 2, updated: 1, skipped: 1, noPhone: 1 });
    expect((await db.waChat.findUniqueOrThrow({ where: { id: fresh.id } })).agentMode).toBe("off");
    expect((await db.waChat.findUniqueOrThrow({ where: { id: withPhone.id } })).agentMode).toBe("support");
  });
});
