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
import { readConnection } from "../src/lib/whatsapp/store/connection";
import { recordMessage } from "../src/lib/whatsapp/store/messages";
import type { WireMessage } from "../src/lib/whatsapp/transport";
import { MEDIA_ATTEMPTS, downloadNextMedia } from "../src/worker/whatsapp/media";
import { WhatsAppWorker } from "../src/worker/whatsapp/worker";
import { GET as mediaGet } from "../src/app/api/admin/whatsapp/chats/[id]/messages/[messageId]/media/route";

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
async function due() {
  await db.waMedia.updateMany({ data: { nextAttemptAt: new Date(Date.now() - 60_000) } });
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
  await db.waChat.deleteMany({ where: { OR: [{ jid: { in: jids } }, { pnJid: { in: jids } }] } });
  jids.length = 0;
  await db.waConnection.deleteMany({ where: { id: "platform" } });
});
afterAll(async () => {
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

    await worker.media();
    const after = await messageRow(message);
    expect(after.media).toMatchObject({ status: "ready", error: null, refEnc: null, bytes: audio.length, attempts: 1 });
    expect(decryptBytes(after.media!.dataEnc!).equals(audio)).toBe(true);
    expect(Buffer.from(after.media!.dataEnc!).includes(audio.subarray(0, 64))).toBe(false);
    expect((await threadPage(before.chat.id)).messages[0].media).toEqual({ state: "ready", mime: "audio/ogg", ptt: true, durationSeconds: 7 });
    // Nada más que descargar.
    expect(await downloadNextMedia((await readConnection()).leaseEpoch, socket(), new AbortController().signal)).toBe(false);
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
    await worker.media();
    expect((await db.waMedia.findUniqueOrThrow({ where: { messageId: row.id } })).status).toBe("ready");
    const page = await threadPage(chat.id);
    expect(page.messages[0]).toMatchObject({ kind: "image", text: "la carta", media: { state: "ready", mime: "image/jpeg" } });
  });

  it("reintenta errores transitorios con espera y se rinde tras el máximo", async () => {
    const { worker } = await boot();
    const message = waMessage(jid(), "audio", upload("/v/t62/inestable.enc", "fail"));
    await socket().emit({ type: "message", message });
    const start = Date.now();
    await worker.media();
    let { media } = await messageRow(message);
    expect(media).toMatchObject({ status: "pending", attempts: 1, claimedAt: null });
    expect(+media!.nextAttemptAt).toBeGreaterThan(start + 20_000);
    // Sin vencer la espera no se vuelve a intentar.
    await worker.media();
    expect(socket().downloads.length).toBe(1);
    for (let attempt = 2; attempt <= MEDIA_ATTEMPTS; attempt++) {
      await due();
      await worker.media();
    }
    ({ media } = await messageRow(message));
    expect(media).toMatchObject({ status: "failed", error: "download_failed", refEnc: null, attempts: MEDIA_ATTEMPTS });
    expect(socket().downloads.length).toBe(MEDIA_ATTEMPTS);
    // Un error transitorio que luego se resuelve termina bien.
    const later = waMessage(jid(), "image", upload("/v/t62/luego.enc", "fail"));
    await socket().emit({ type: "message", message: later });
    await worker.media();
    servers.set("/v/t62/luego.enc", randomBytes(100));
    await due();
    await worker.media();
    expect((await messageRow(later)).media).toMatchObject({ status: "ready", attempts: 2 });
  });

  it("caducado en WhatsApp: pide una sola resubida; si el teléfono lo tiene, lo descarga", async () => {
    const { worker } = await boot();
    const gone = waMessage(jid(), "audio", upload("/v/t62/viejo.enc", "gone"));
    await socket().emit({ type: "message", message: gone });
    await worker.media();
    expect((await messageRow(gone)).media).toMatchObject({ status: "failed", error: "expired", reuploaded: true, refEnc: null });
    expect(socket().reuploads).toEqual([{ messageId: gone.messageId, fromMe: false }]);

    const audio = randomBytes(800);
    const renewed = waMessage(jid(), "audio", upload("/v/t62/caducado.enc", "gone"));
    socket().reuploadTo = upload("/v/t62/resubido.enc", audio);
    await socket().emit({ type: "message", message: renewed });
    await worker.media();
    const { media } = await messageRow(renewed);
    expect(media).toMatchObject({ status: "ready", reuploaded: true });
    expect(decryptBytes(media!.dataEnc!).equals(audio)).toBe(true);
    expect(socket().reuploads.length).toBe(2);
    expect(socket().downloads.slice(-2)).toEqual(["/v/t62/caducado.enc", "/v/t62/resubido.enc"]);

    // Resubida concedida pero la ruta nueva falla de forma transitoria: se
    // guarda la ruta nueva y el reintento ya no pide otra resubida.
    const flaky = waMessage(jid(), "image", upload("/v/t62/otra.enc", "gone"));
    socket().reuploadTo = upload("/v/t62/otra-nueva.enc", "fail");
    await socket().emit({ type: "message", message: flaky });
    await worker.media();
    expect((await messageRow(flaky)).media).toMatchObject({ status: "pending", reuploaded: true });
    servers.set("/v/t62/otra-nueva.enc", randomBytes(10));
    await due();
    await worker.media();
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
    await worker.media();
    expect((await messageRow(hidden)).media).toMatchObject({ status: "failed", error: "too_large", dataEnc: null });
    expect(socket().downloads).toEqual(["/v/t62/grande.enc"]);
  });

  it("un tipo no permitido no se descarga y la ruta responde 415", async () => {
    const { worker } = await boot();
    const message = waMessage(jid(), "audio", upload("/v/t62/wav.enc", randomBytes(10)), { mimetype: "audio/wav" });
    await socket().emit({ type: "message", message });
    const { chat, row, media } = await messageRow(message);
    expect(media).toMatchObject({ status: "failed", error: "unsupported", refEnc: null });
    await worker.media();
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
    const downloading = worker.media();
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
    const downloading = first.worker.media();
    await vi.waitFor(() => expect(socket().downloads.length).toBe(1));
    expect((await messageRow(message)).media).toMatchObject({ status: "pending", attempts: 1 });
    expect((await messageRow(message)).media?.claimedAt).not.toBeNull();
    // El proceso se detiene con la descarga en vuelo.
    await first.worker.stop();
    const second = await boot();
    expect(second.epoch).toBeGreaterThan(first.epoch);
    expect((await messageRow(message)).media?.claimedAt).toBeNull();
    await second.worker.media();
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
    await worker.media();
    await socket().emit({ type: "message", message: pending });
    const { chat, row } = await messageRow(ready);
    expect((await serve(chat.id, row.id)).status).toBe(200);
    await socket().emit({ type: "revoke", jid: ready.jid, messageId: ready.messageId });
    await socket().emit({ type: "revoke", jid: pending.jid, messageId: pending.messageId });
    expect(await db.waMedia.count({ where: { message: { chatId: chat.id } } })).toBe(0);
    expect((await serve(chat.id, row.id)).status).toBe(404);
    expect(await downloadNextMedia(epoch, socket(), new AbortController().signal)).toBe(false);
    expect((await threadPage(chat.id)).messages.every(m => m.revoked && !m.media)).toBe(true);
    // Repetir el mensaje (historial) no restaura el archivo de uno eliminado.
    await socket().emit({ type: "message", message: ready });
    expect(await db.waMedia.count({ where: { message: { chatId: chat.id } } })).toBe(0);
  });

  it("si la ruta ve un mensaje eliminado con archivo, lo borra y responde 404", async () => {
    const { worker } = await boot();
    const message = waMessage(jid(), "image", upload("/v/t62/x.enc", randomBytes(50)));
    await socket().emit({ type: "message", message });
    await worker.media();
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
    await worker.media();
    await worker.media();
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
    await worker.media();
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
    await worker.media();
    expect((await messageRow(expired)).media).toMatchObject({ status: "failed", error: "expired" });
    const again = { ...expired, media: { ...expired.media!, directPath: upload("/v/t62/nuevo2.enc", randomBytes(30)) } };
    await socket().emit({ type: "history", messages: [again] });
    while (await worker.drain()) { /* importar */ }
    expect((await messageRow(expired)).media).toMatchObject({ status: "pending", attempts: 0, reuploaded: false });
    await worker.media();
    expect((await messageRow(expired)).media?.status).toBe("ready");
  });
});

describe("ruta del archivo en el panel", () => {
  async function readyAudio() {
    const { worker } = await boot();
    const audio = randomBytes(1000);
    const message = waMessage(jid(), "audio", upload("/v/t62/ruta.enc", audio));
    await socket().emit({ type: "message", message });
    await worker.media();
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
