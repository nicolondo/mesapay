import { decrypt } from "../src/lib/crypto";
import { spawn } from "node:child_process";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { db } from "../src/lib/db";
import { databaseAuth, outboundMessage } from "../src/lib/whatsapp/baileysTransport";
import { FakeTransport } from "../src/lib/whatsapp/fakeTransport";
import type { WireMessage } from "../src/lib/whatsapp/transport";
import { listChats } from "../src/lib/whatsapp/panel/chats";
import * as crm from "../src/lib/whatsapp/crm";
import * as auth from "../src/lib/whatsapp/store/authKeys";
import { acquire, readConnection, writeConnection, requestDisconnect } from "../src/lib/whatsapp/store/connection";
import { excludeChat, resolveChat, transitionChat } from "../src/lib/whatsapp/store/chats";
import { readThread, recordMessage } from "../src/lib/whatsapp/store/messages";
import { claimNext, enqueue } from "../src/lib/whatsapp/store/outbox";
import { drainHistory } from "../src/worker/whatsapp/inbound";
import { sendNext } from "../src/worker/whatsapp/outbound";
import { retryDelay, WhatsAppWorker } from "../src/worker/whatsapp/worker";

const database = new URL(process.env.DATABASE_URL ?? "postgres://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(database.hostname) || !/^\/mesapay_[a-z_]*(test|validation)$/.test(database.pathname))
  throw new Error("Isolated local test database required");

const sockets: FakeTransport[] = [];
const workers: WhatsAppWorker[] = [];
const jids: string[] = [];
const keyIds: { type: string; keyId: string }[] = [];
let connection: string | undefined;
let settingsId: string | undefined;
const socket = () => sockets[sockets.length - 1];
function makeWorker() {
  const worker = new WhatsAppWorker(async () => {
    const transport = new FakeTransport();
    sockets.push(transport);
    return transport;
  });
  workers.push(worker);
  return worker;
}
function jid(domain = "s.whatsapp.net") {
  const id = "573" + randomInt(100_000_000, 1_000_000_000) + "@" + domain;
  jids.push(id);
  return id;
}
function message(jid: string, fromMe = false, messageId: string = randomUUID()): WireMessage {
  return { jid, fromMe, messageId, kind: "text", timestampMs: Date.now() - 1000, text: "contenido privado" };
}
const queue = (chatId: string) => enqueue({ chatId, text: "respuesta privada", author: "owner_panel", idempotencyKey: randomUUID() });
async function boot() {
  const worker = makeWorker();
  expect(await worker.start()).toBe(true);
  await worker.control();
  await socket().emit({ type: "open" });
  return { worker, epoch: (await readConnection()).leaseEpoch };
}

beforeAll(() => { vi.stubEnv("MESAPAY_SECRET_KEY", randomBytes(32).toString("hex")); });
beforeEach(async () => {
  // clearAll es parte del comportamiento probado. No usar una sesión preexistente.
  expect(await db.waAuthKey.count()).toBe(0);
  expect(await db.waChat.count()).toBe(0);
  expect(await db.waHistoryBatch.count()).toBe(0);
  connection = (await db.waConnection.create({ data: { desiredState: "connected" } })).id;
});
afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.stop();
  sockets.length = 0;
  if (settingsId) await db.waAgentSettings.delete({ where: { id: settingsId } });
  settingsId = undefined;
  await db.waHistoryBatch.deleteMany({ where: { jid: { in: jids } } });
  await db.waChat.deleteMany({ where: { jid: { in: jids.splice(0) } } });
  if (keyIds.length) await auth.deleteMany(keyIds.splice(0));
  if (connection) await db.waConnection.delete({ where: { id: connection } });
  connection = undefined;
});
afterAll(async () => { await db.$disconnect(); vi.unstubAllEnvs(); });

it("serializes credentials and Signal types across cache instances, including enumeration and tombstones", async () => {
  const { epoch } = await boot();
  const id = randomUUID();
  const types = ["lid-mapping", "device-list", "message-secret", "tctoken", "app-state-sync-key"] as const;
  keyIds.push({ type: "creds", keyId: "me" }, ...types.map(type => ({ type, keyId: id })));
  const session = await databaseAuth(epoch);
  const secret = randomBytes(32);
  await Promise.all([
    session.state.keys.set({
      "lid-mapping": { [id]: "one" }, "device-list": { [id]: ["a"] },
      "message-secret": { [id]: { secret } }, tctoken: { [id]: { token: secret } },
      "app-state-sync-key": { [id]: { keyData: secret } },
    }),
    session.save(),
    session.state.keys.set({ "lid-mapping": { [id]: "two" } }),
  ]);
  await session.finish();
  const reopened = await databaseAuth(epoch);
  expect(reopened.state.creds.noiseKey.private).toEqual(session.state.creds.noiseKey.private);
  const store = reopened.state.keys;
  for (const type of types) {
    const ids = [];
    for await (const key of store.listIds!(type)) ids.push(key);
    expect(ids).toEqual([id]);
  }
  expect((await store.get("lid-mapping", [id]))[id]).toBe("two");
  expect((await store.get("message-secret", [id]))[id].secret).toEqual(secret);
  expect((await store.get("app-state-sync-key", [id]))[id].keyData).toEqual(secret);
  await store.set({ tctoken: { [id]: null } });
  expect(await store.get("tctoken", [id])).toEqual({});
  await reopened.finish();
});

it("recovers an inherited sending row only on a real outbound echo, never resending either row", async () => {
  const c = await resolveChat({ jid: jid() });
  const { worker, epoch } = await boot();
  const confirmed = await queue(c.id);
  await claimNext(epoch);
  await recordMessage({ chatId: c.id, fromMe: true, waMessageId: confirmed.waMessageId, source: "live", sentAt: new Date() });
  await db.waOutbox.update({ where: { id: confirmed.id }, data: { status: "sending", sentAt: null } });
  const missing = await queue(c.id);
  await claimNext(epoch);
  await db.waOutbox.update({ where: { id: missing.id }, data: { socketWriteAt: new Date() } });
  await worker.stop();
  const next = await boot();
  expect(await db.waOutbox.findUnique({ where: { id: confirmed.id } })).toMatchObject({ status: "sent" });
  expect(await db.waOutbox.findUnique({ where: { id: missing.id } })).toMatchObject({ status: "uncertain" });
  await next.worker.send();
  expect(socket().sent).toEqual([]);
  await socket().emit({ type: "ack", messageId: missing.waMessageId });
  expect(await db.waOutbox.findUnique({ where: { id: missing.id } })).toMatchObject({ status: "sent" });
});

it("sends the persisted id after typing, waits for an ACK and treats phone messages differently from echoes", async () => {
  const { worker } = await boot();
  const c = await resolveChat({ jid: jid() });
  const row = await queue(c.id);
  await worker.send();
  expect(socket().typing).toEqual([true, false]);
  expect(socket().sent).toMatchObject([{ messageId: row.waMessageId, jid: c.jid }]);
  expect(await db.waOutbox.findUnique({ where: { id: row.id } })).toMatchObject({ status: "sending" });
  await socket().emit({ type: "ack", messageId: row.waMessageId });
  expect(await db.waOutbox.findUnique({ where: { id: row.id } })).toMatchObject({ status: "sent" });
  expect(await resolveChat({ jid: c.jid })).toMatchObject({ agentState: "paused_human", pausedReason: "owner_panel" });
  const pending = await queue(c.id);
  const owner = { ...message(c.jid, true), timestampMs: +(await readThread(c.id))[0].sentAt + 100 };
  await socket().emit({ type: "message", message: owner });
  await socket().emit({ type: "message", message: owner });
  expect(await resolveChat({ jid: c.jid })).toMatchObject({ agentState: "paused_human", pausedReason: "owner_phone" });
  expect(await db.waOutbox.findUnique({ where: { id: pending.id } })).toMatchObject({ status: "cancelled" });
  expect((await readThread(c.id)).map(m => m.author)).toEqual(["owner_panel", "owner_phone"]);
});

it("recognizes an echo under another JID before mapping and attaches it only after the merge", async () => {
  const { epoch } = await boot();
  const pn = await resolveChat({ jid: jid() });
  const lid = jid("lid");
  const row = await queue(pn.id);
  await claimNext(epoch);
  await socket().emit({ type: "message", message: message(lid, true, row.waMessageId) });
  expect(await db.waOutbox.findUnique({ where: { id: row.id } })).toMatchObject({ status: "sent" });
  expect(await resolveChat({ jid: lid })).toMatchObject({ agentState: "idle", pnJid: null });
  await socket().emit({ type: "identity", identity: { jid: lid, altJid: pn.jid } });
  expect(await readThread(pn.id)).toMatchObject([{ author: "owner_panel", outboxId: row.id }]);
});

it("ignores non-individual destinations and merges a late mapping without duplicating live events", async () => {
  await boot();
  const pn = jid(), opaque = jid("lid");
  const ignored = ["status@broadcast", ...["newsletter", "broadcast", "g.us", "hosted", "hosted.lid", "bot", "other"].map(jid)];
  for (const id of ignored) await socket().emit({ type: "message", message: message(id) });
  expect(await db.waChat.count()).toBe(0);
  const msg = message(pn);
  for (const m of [msg, msg, message(opaque)]) await socket().emit({ type: "message", message: m });
  await socket().emit({ type: "identity", identity: { jid: opaque, altJid: pn } });
  expect(await db.waChat.count()).toBe(1);
  const c = await resolveChat({ jid: opaque });
  expect(c.pnJid).toBe(pn);
  expect(await readThread(c.id)).toHaveLength(2);
});

it("marks conflicting aliases and keeps each message on its primary JID", async () => {
  await boot();
  const pn = jid(), old = jid("lid"), replacement = jid("lid");
  const original = await resolveChat({ jid: pn, altJid: old });
  for (const [primary, altJid] of [[pn, replacement], [replacement, pn]]) {
    await socket().emit({ type: "message", message: { ...message(primary), altJid } });
    const c = await resolveChat({ jid: primary });
    expect(c.identityConflictAt).toBeInstanceOf(Date);
    expect(await readThread(c.id)).toHaveLength(1);
  }
  expect(await resolveChat({ jid: pn })).toMatchObject({ id: original.id, lidJid: old });
  expect((await resolveChat({ jid: replacement })).pnJid).toBeNull();
});

it("durably stages encrypted history, replays a partial batch after restart and never pauses on history", async () => {
  const { worker, epoch } = await boot();
  const id = jid();
  const messages = Array.from({ length: 55 }, () => message(id, true));
  await socket().emit({ type: "history", messages });
  await socket().emit({ type: "history", messages });
  const rows = await db.waHistoryBatch.findMany({ where: { jid: id } });
  expect(rows).toHaveLength(3);
  expect(rows[0].payloadEnc).not.toContain(messages[0].text!);
  let count = 0;
  await drainHistory(epoch, () => ++count > 3);
  const c = await resolveChat({ jid: id });
  expect(await readThread(c.id)).toHaveLength(3);
  await socket().emit({ type: "message", message: message(id) });
  expect(await readThread(c.id)).toHaveLength(4);
  await worker.stop();
  const next = await boot();
  while (await next.worker.drain()) { /* agotar los bloques pendientes */ }
  await socket().emit({ type: "history", messages });
  while (await next.worker.drain()) { /* incluso otra importación completa */ }
  expect(await readThread(c.id)).toHaveLength(56);
  expect((await resolveChat({ jid: id })).agentState).toBe("idle");
  expect(await db.waHistoryBatch.count()).toBe(0);
  await socket().emit({ type: "history", messages });
  await excludeChat(c.id);
  await socket().emit({ type: "history", messages });
  expect(await db.waHistoryBatch.count()).toBe(0);
  expect(await readThread(c.id)).toEqual([]);
});

it("denies a second process, rechecks the lease after typing and closes on lease loss", async () => {
  const { worker, epoch } = await boot();
  const contender = makeWorker();
  expect(await contender.start()).toBe(false);
  expect(sockets).toHaveLength(1);
  const c = await resolveChat({ jid: jid() });
  await queue(c.id);
  await sendNext(epoch, socket(), new AbortController().signal, async () => {
    await db.waConnection.update({ where: { id: "platform" }, data: { leaseExpiresAt: new Date(Date.now() - 60_000) } });
    expect(await acquire("successor")).toBe(epoch + 1);
  });
  expect(socket().sent).toEqual([]);
  expect(socket().typing).toEqual([true]);
  expect(await worker.heartbeat()).toBe(false);
  expect(socket().closed).toBe(1);
  expect(socket().logouts).toBe(0);
  await expect(writeConnection({ status: "error" }, epoch)).rejects.toThrow("WA_LEASE_LOST");
  await expect(auth.clearAll(epoch)).rejects.toThrow("WA_LEASE_LOST");
});

it("pairs only when desired, clears QR on open and logs out and clears all credentials when disconnected", async () => {
  await writeConnection({ desiredState: "disconnected" });
  const worker = makeWorker();
  await worker.start();
  await worker.control();
  expect(sockets).toHaveLength(0);
  await writeConnection({ desiredState: "connected" });
  await worker.control();
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  try {
    await socket().emit({ type: "qr", value: "qr-private", expiresAt: new Date(Date.now() + 30_000) });
    expect(await readConnection()).toMatchObject({ status: "pairing", qr: "qr-private" });
    await socket().emit({ type: "open", phone: "+573001234567", displayName: "private-owner" });
    await socket().emit({ type: "message", message: { ...message(jid()), pushName: "private-name" } });
    expect(log.mock.calls).toEqual([["wa:state", "pairing", ""], ["wa:state", "open", ""]]);
  } finally { log.mockRestore(); }
  expect(await readConnection()).toMatchObject({ status: "open", qr: null, qrExpiresAt: null });
  keyIds.push({ type: "creds", keyId: "me" }, { type: "session", keyId: randomUUID() });
  await auth.setMany(keyIds.map(key => ({ ...key, value: "sensitive" })));
  await writeConnection({ desiredState: "disconnected" });
  await worker.control();
  expect(socket().logouts).toBe(1);
  expect(socket().closed).toBe(1);
  expect(await db.waAuthKey.count()).toBe(0);
  expect((await readConnection()).status).toBe("disconnected");
});

it("revokes an established session when the owner disconnected during a restart", async () => {
  const { worker } = await boot();
  keyIds.push({ type: "creds", keyId: "me" });
  await auth.setMany([{ ...keyIds[0], value: "session" }]);
  await worker.stop();
  expect(socket().logouts).toBe(0);
  await writeConnection({ desiredState: "disconnected" });
  const next = makeWorker();
  await next.start();
  await next.control();
  expect(socket().logouts).toBe(1);
  expect(await db.waAuthKey.count()).toBe(0);
  expect(await readConnection()).toMatchObject({ status: "disconnected", lastError: null });
});

it.each([
  [401, "logged_out", "logged_out"], [440, "error", "connection_replaced"], [405, "error", "wa_web_version_rejected"],
] as const)("stops reconnecting after %s and clears credentials only on 401", async (code, status, lastError) => {
  const { worker } = await boot();
  await writeConnection({ agentEnabled: true });
  keyIds.push({ type: "creds", keyId: "me" });
  await auth.setMany([{ ...keyIds[0], value: "session" }]);
  await socket().emit({ type: "close", code });
  await worker.control();
  expect(sockets).toHaveLength(1);
  expect(await readConnection()).toMatchObject({ status, lastError, agentEnabled: false });
  expect(await db.waAuthKey.count()).toBe(code === 401 ? 0 : 1);
});

it("recreates the socket immediately after 515 and backs off on 408", async () => {
  const { worker } = await boot();
  const first = socket();
  await first.emit({ type: "close", code: 515 });
  expect(first.closed).toBe(1);
  expect(sockets).toHaveLength(2);
  await first.emit({ type: "close", code: 401 });
  await socket().emit({ type: "open" });
  await socket().emit({ type: "close", code: 408 });
  await worker.control();
  expect(sockets).toHaveLength(2);
  expect(await readConnection()).toMatchObject({ status: "connecting", lastError: "network_retry" });
  expect(retryDelay(4)).toBeGreaterThan(retryDelay(1));
});

it("runs the actual tsx entry in fake mode and exits cleanly when current moves", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "mesapay-wa-"));
  const current = path.join(dir, "current");
  await mkdir(path.join(dir, "a"));
  await mkdir(path.join(dir, "b"));
  await symlink("a", current);
  const child = spawn(process.execPath, ["--import", "tsx", "src/worker/whatsapp/main.ts", "--fake"], {
    stdio: "ignore", env: { ...process.env, NODE_ENV: "test", WHATSAPP_CURRENT_PATH: current },
  });
  const exit = new Promise<number | null>(resolve => child.once("exit", resolve));
  try {
    const limit = Date.now() + 8000;
    while ((await readConnection()).status !== "open" && Date.now() < limit && child.exitCode === null) await wait(75);
    expect(await readConnection()).toMatchObject({ status: "open", lastHeartbeatAt: expect.any(Date) });
    await unlink(current);
    await symlink("b", current);
    expect(await exit).toBe(0);
    expect((await readConnection()).leaseOwner).toBeNull();
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
    await exit;
    await rm(dir, { recursive: true, force: true });
  }
});

it("orders a real logout under the active lease and fences a racing credentials update", async () => {
  const { worker, epoch } = await boot();
  await writeConnection({ agentEnabled: true });
  const key = { type: "creds", keyId: "me", value: "opaque" };
  keyIds.push({ type: key.type, keyId: key.keyId });
  await auth.setMany([key], epoch);
  expect(await requestDisconnect()).toBe("requested");
  expect((await readConnection()).agentEnabled).toBe(false);
  expect(await auth.get("creds", "me")).toBe("opaque");
  await Promise.all([worker.control(), expect(auth.setMany([key], epoch)).rejects.toThrow("WA_DISCONNECT_PENDING")]);
  await expect(auth.setMany([key], epoch)).rejects.toThrow("WA_DISCONNECT_PENDING");
  expect(socket().logouts).toBe(1);
  expect((await readConnection()).status).toBe("disconnected");
  expect(await db.waAuthKey.count()).toBe(0);
});

it("takes a fresh epoch to clear credentials without a worker and fences its predecessor", async () => {
  const { epoch } = await boot();
  await writeConnection({ agentEnabled: true });
  const key = { type: "creds", keyId: "me", value: "opaque" };
  keyIds.push({ type: key.type, keyId: key.keyId });
  await auth.setMany([key], epoch);
  await db.waConnection.update({ where: { id: "platform" }, data: { leaseExpiresAt: new Date(Date.now() - 60_000) } });
  expect(await requestDisconnect()).toBe("disconnected");
  await expect(auth.setMany([key], epoch)).rejects.toThrow("WA_LEASE_LOST");
  expect(await readConnection()).toMatchObject({ status: "disconnected", agentEnabled: false, leaseOwner: null, leaseEpoch: epoch + 1 });
  const next = makeWorker();
  await next.start();
  await next.control();
  expect(sockets).toHaveLength(1);
  expect(await db.waAuthKey.count()).toBe(0);
});

it("T2.1 signals each auth failure without poisoning later operations or erasing the keys", async () => {
  const { epoch } = await boot();
  keyIds.push({ type: "creds", keyId: "me" });
  const failed = vi.fn();
  const session = await databaseAuth(epoch, failed);
  const setter = vi.spyOn(auth, "setMany").mockRejectedValueOnce(new Error("simulated"));
  try {
    await expect(session.save()).rejects.toThrow("simulated");
    await expect(session.save()).resolves.toBeUndefined();
    expect(failed).toHaveBeenCalledOnce();
  } finally { setter.mockRestore(); }
  const getter = vi.spyOn(auth, "getMany").mockRejectedValueOnce(new Error("read"));
  try {
    await expect(session.state.keys.get("session", ["missing"])).rejects.toThrow("read");
    expect(failed).toHaveBeenCalledTimes(2);
  } finally { getter.mockRestore(); }
  await session.finish();
  await writeConnection({ agentEnabled: true });
  await socket().emit({ type: "auth_error" });
  expect(await readConnection()).toMatchObject({ status: "error", agentEnabled: false, lastError: "auth_error" });
  expect(await auth.get("creds", "me")).toBeTruthy();
});

it("T2.2 drains live events and history already emitted when SIGTERM starts", async () => {
  const { worker } = await boot();
  const id = jid();
  worker.requestStop();
  const first = socket().emit({ type: "message", message: message(id) });
  const history = socket().emit({ type: "history", messages: [message(id)] });
  await Promise.all([first, history, worker.stop()]);
  expect(await db.waHistoryBatch.count({ where: { jid: id } })).toBe(2);
  const next = await boot();
  while (await next.worker.drain()) { /* restore */ }
  expect(await db.waMessage.count({ where: { chat: { jid: id } } })).toBe(2);
});

it("T2.3 rejects unbounded ids, filters cleartext metadata and continues", async () => {
  await boot();
  const id = jid();
  await socket().emit({ type: "message", message: { ...message(id), mediaMime: "private", quotedWaId: "secret data" } });
  await socket().emit({ type: "message", message: message(id, false, randomBytes(3000).toString("hex")) });
  await socket().emit({ type: "message", message: { ...message(id), kind: "image", mediaMime: "image/jpeg" } });
  const rows = await readThread((await resolveChat({ jid: id })).id);
  expect(rows).toHaveLength(2);
  expect(rows.every(r => r.quotedWaId === null && (!r.mediaMime || r.mediaMime === "image/jpeg"))).toBe(true);
});

it.each([403, 411])("T2.4 stops on fatal %s across restarts", async code => {
  const { worker } = await boot();
  await writeConnection({ agentEnabled: true });
  await socket().emit({ type: "close", code });
  expect(await readConnection()).toMatchObject({ status: "error", agentEnabled: false, lastError: code === 403 ? "forbidden" : "multidevice_mismatch" });
  await worker.stop();
  const next = makeWorker();
  await next.start();
  await next.control();
  expect(sockets).toHaveLength(1);
});

it("T2.5 waits for a fresh owner decision after exhausting QR codes", async () => {
  const { worker } = await boot();
  await writeConnection({ agentEnabled: true });
  await socket().emit({ type: "close", code: 408, pairingExpired: true });
  await worker.control();
  expect(await readConnection()).toMatchObject({ desiredState: "disconnected", status: "disconnected", agentEnabled: false, lastError: "pairing_expired" });
});

it("T2.6 returns owned text only for the matching destination, never after exclusion", async () => {
  const { epoch } = await boot();
  const c = await resolveChat({ jid: jid() });
  const row = await queue(c.id);
  const key = { remoteJid: c.jid, id: row.waMessageId, fromMe: true };
  expect(await outboundMessage(key)).toBeUndefined();
  await sendNext(epoch, socket(), new AbortController().signal, async () => {});
  expect(await outboundMessage(key)).toEqual({ conversation: "respuesta privada" });
  expect(await outboundMessage({ ...key, fromMe: false })).toBeUndefined();
  expect(await outboundMessage({ ...key, remoteJid: jid() })).toBeUndefined();
  await excludeChat(c.id);
  expect(await outboundMessage(key)).toBeUndefined();
});

it("T2.7 never materializes the address book", async () => {
  const { worker } = await boot();
  const identities = Array.from({ length: 40 }, () => ({ jid: jid("lid"), altJid: jid() }));
  for (const identity of identities) await socket().emit({ type: "identity", identity });
  await socket().emit({ type: "history", identities, messages: [] });
  while (await worker.drain()) { /* drain */ }
  expect(await db.waChat.count()).toBe(0);
  expect(await db.waHistoryBatch.count()).toBe(0);
});

it.each([463, 479] as const)("T2.8 records server rejection %s without retry", async code => {
  const { epoch } = await boot();
  const c = await resolveChat({ jid: jid() });
  const row = await queue(c.id);
  await sendNext(epoch, socket(), new AbortController().signal, async () => {});
  await socket().emit({ type: "rejected", messageId: row.waMessageId, code });
  expect(await db.waOutbox.findUnique({ where: { id: row.id } })).toMatchObject({ status: "failed", lastError: "server_" + code });
  expect(await claimNext(epoch)).toBeNull();
});

it("T2.9 requeues only work interrupted before handing it to the socket", async () => {
  const { worker, epoch } = await boot();
  const c = await resolveChat({ jid: jid() });
  const row = await queue(c.id);
  await claimNext(epoch);
  await worker.stop();
  await boot();
  expect(await db.waOutbox.findUnique({ where: { id: row.id } })).toMatchObject({ status: "queued" });
});

it("T2.10 persists only the technical failure code", async () => {
  const { worker } = await boot();
  await worker.fatal();
  expect(await readConnection()).toMatchObject({ status: "error", agentEnabled: false, lastError: "worker_failed" });
});

it("T2.12 scrubs revoked incoming text and preview without restoring it on replay", async () => {
  await boot();
  const m = message(jid());
  await socket().emit({ type: "message", message: m });
  await socket().emit({ type: "revoke", jid: m.jid, messageId: m.messageId });
  await socket().emit({ type: "message", message: m });
  const c = await resolveChat({ jid: m.jid });
  expect(await readThread(c.id)).toMatchObject([{ kind: "other", text: null }]);
  expect(c.lastMessagePreviewEnc).toBeNull();
});

it("T2.14 purges keys even if the remote logout fails", async () => {
  const { worker } = await boot();
  await writeConnection({ agentEnabled: true });
  socket().failLogout = true;
  await requestDisconnect();
  await worker.control();
  expect(await readConnection()).toMatchObject({ status: "disconnected", agentEnabled: false, lastError: "logout_failed" });
});

it("N1 never starves a panel message behind a paused agent and never repeats typing", async () => {
  const { epoch } = await boot();
  await writeConnection({ agentEnabled: true });
  const config = await db.waAgentSettings.create({ data: { businessHours: { start: 0, end: 24 } } });
  settingsId = config.id;
  const c = await resolveChat({ jid: jid() });
  await db.waChat.update({ where: { id: c.id }, data: { agentMode: "sales" } });
  const agent = await enqueue({ chatId: c.id, author: "agent", text: "A", idempotencyKey: randomUUID() });
  const signal = new AbortController().signal;
  await sendNext(epoch, socket(), signal, async () => { await queue(c.id); });
  for (let i = 0; i < 4; i++) await sendNext(epoch, socket(), signal, async () => {});
  expect(socket().sent).toMatchObject([{ text: "respuesta privada" }]);
  expect(socket().typing.filter(Boolean)).toHaveLength(2);
  expect(await db.waOutbox.findUnique({ where: { id: agent.id } })).toMatchObject({ status: "cancelled", cancelReason: "owner_panel" });
});

it("N1 backs off unpublished work without charging an attempt or repeating presence", async () => {
  const { epoch } = await boot();
  const c = await resolveChat({ jid: jid() });
  const first = await queue(c.id);
  const next = await queue(c.id);
  const abort = new AbortController();
  await sendNext(epoch, socket(), abort.signal, async () => abort.abort());
  const retried = await db.waOutbox.findUniqueOrThrow({ where: { id: first.id } });
  expect(retried.status).toBe("queued");
  expect(retried.attempts).toBe(0);
  expect((await claimNext(epoch))?.id).toBe(next.id);
});

it("R1 preserves credentials but allows restart on transient auth storage errors", async () => {
  const { worker } = await boot();
  await writeConnection({ agentEnabled: true });
  await socket().emit({ type: "auth_error", transient: true });
  expect(await readConnection()).toMatchObject({ lastError: "auth_failed", agentEnabled: true });
  await worker.stop();
  const next = makeWorker();
  await next.start();
  await next.control();
  expect(sockets).toHaveLength(1);
  await db.waConnection.update({ where: { id: "platform" }, data: { authRetryAt: new Date(Date.now() - 60_000) } });
  await next.control();
  expect(sockets).toHaveLength(2);
  await socket().emit({ type: "open" });
  await db.waConnection.update({ where: { id: "platform" }, data: { connectedAt: new Date(Date.now() - 60_000) } });
  await next.heartbeat();
  expect((await readConnection()).authFailureCount).toBe(0);
});

it("N2 refuses reconnect while logout is pending and reports discarded writes", async () => {
  const { worker, epoch } = await boot();
  await requestDisconnect();
  await expect(writeConnection({ desiredState: "connected" })).rejects.toThrow("WA_DISCONNECT_PENDING");
  await expect(auth.setMany([], epoch)).rejects.toThrow("WA_DISCONNECT_PENDING");
  await worker.control();
  await writeConnection({ desiredState: "connected" });
  await worker.control();
  expect(sockets).toHaveLength(2);
});

it("R2 keeps logout_failed on repeated disconnect after the worker exits", async () => {
  const { worker } = await boot();
  socket().failLogout = true;
  await requestDisconnect();
  await worker.control();
  await worker.stop();
  await requestDisconnect();
  expect((await readConnection()).lastError).toBe("logout_failed");
});

it("persists 5000 pending live events encrypted within the termination budget", async () => {
  const { worker } = await boot();
  const id = jid();
  const events = Array.from({ length: 5000 }, () => socket().emit({ type: "message", message: message(id) }));
  const start = performance.now();
  await worker.stop();
  await Promise.all(events);
  const batches = await db.waHistoryBatch.findMany({ where: { jid: id } });
  expect(batches.length).toBeGreaterThan(0);
  const ids = batches.flatMap(b => {
    const data = JSON.parse(decrypt(b.payloadEnc));
    expect(data.live).toBe(true);
    return data.messages.map((m: WireMessage) => m.messageId);
  });
  expect(new Set(ids).size + await db.waMessage.count({ where: { chat: { jid: id } } })).toBe(5000);
  expect(performance.now() - start).toBeLessThan(30_000);
  const next = await boot();
  await next.worker.drain();
  expect(await db.waMessage.count({ where: { source: "live", chat: { jid: id } } })).toBeGreaterThan(0);
}, 45_000);

it("revocation before history import creates a content-free tombstone", async () => {
  const { worker } = await boot();
  const m = message(jid());
  await socket().emit({ type: "history", messages: [m] });
  await socket().emit({ type: "revoke", jid: m.jid, messageId: m.messageId });
  await worker.drain();
  expect(await readThread((await resolveChat({ jid: m.jid })).id)).toMatchObject([{ kind: "other", text: null }]);
});

it("C2 quarantines damaged live data once and continues draining healthy batches", async () => {
  const { worker } = await boot();
  const id = jid();
  const bad = await db.waHistoryBatch.create({ data: { id: randomUUID(), jid: id, live: true, payloadEnc: "unreadable" } });
  await socket().emit({ type: "history", messages: [message(id)] });
  expect(await worker.drain()).toBe(true);
  expect(await worker.drain()).toBe(true);
  expect(await worker.drain()).toBe(false);
  expect(await db.waHistoryBatch.findUnique({ where: { id: bad.id } })).toMatchObject({ failedAt: expect.any(Date) });
  expect(await readConnection()).toMatchObject({ status: "open", failedBatchCount: 1 });
  expect(await db.waMessage.count({ where: { chat: { jid: id } } })).toBe(1);
  await worker.stop();
  const next = await boot();
  expect(await next.worker.drain()).toBe(false);
  expect((await readConnection()).failedBatchCount).toBe(1);
});

it("C3 bounds pending live objects during a burst and spills before shutdown", async () => {
  const { worker } = await boot();
  const id = jid();
  const batch = Array.from({ length: 2000 }, () => socket().emit({ type: "message", message: message(id) }));
  const queued = worker.pendingMessages;
  await Promise.all(batch);
  expect(queued).toBeLessThanOrEqual(256);
  expect(socket().pressure).toContain(true);
  expect(socket().pressure.at(-1)).toBe(false);
  const spilled = await db.waHistoryBatch.findMany({ where: { jid: id, live: true } });
  expect(spilled.length).toBeGreaterThan(0);
  const count = spilled.reduce((n, b) => n + JSON.parse(decrypt(b.payloadEnc)).messages.length, 0);
  expect(count + await db.waMessage.count({ where: { chat: { jid: id } } })).toBe(batch.length);
}, 45_000);

it("C4 persists increasing auth backoff, stops after five and permits explicit intervention", async () => {
  let { worker } = await boot();
  let previous = 0;
  await writeConnection({ agentEnabled: true });
  for (let n = 1; n <= 5; n++) {
    const before = Date.now();
    await socket().emit({ type: "auth_error", transient: true });
    await worker.stop();
    const state = await readConnection();
    expect(state.authFailureCount).toBe(n);
    expect(state.agentEnabled).toBe(n < 5);
    worker = makeWorker();
    await worker.start();
    await worker.control();
    expect(sockets).toHaveLength(n);
    if (n < 5) {
      const ms = +state.authRetryAt! - before;
      expect(ms).toBeGreaterThan(previous);
      previous = ms;
      await db.waConnection.update({ where: { id: "platform" }, data: { authRetryAt: new Date(before - 60_000) } });
      await worker.control();
      await socket().emit({ type: "open" });
    } else {
      expect(state.lastError).toBe("auth_retry_exhausted");
      await writeConnection({ desiredState: "connected", status: "connecting", lastError: null });
      await worker.control();
      expect(sockets).toHaveLength(6);
      expect((await readConnection()).authFailureCount).toBe(0);
    }
  }
});

it("C5 drains interrupted live batches oldest first without pausing for a stale human turn", async () => {
  const { worker } = await boot();
  const id = jid();
  const c = await resolveChat({ jid: id });
  await db.waChat.update({ where: { id: c.id }, data: { lastAgentOutAt: new Date() } });
  worker.requestStop();
  const turns = [10, 40, 20].map(t => ({ ...message(id, true), timestampMs: Date.now() - t * 1000 }));
  await Promise.all(turns.map(m => socket().emit({ type: "message", message: m })));
  await worker.stop();
  const next = await boot();
  await next.worker.drain();
  const first = await db.waMessage.findFirstOrThrow({ where: { chatId: c.id } });
  expect(first.waMessageId).toBe(turns[1].messageId);
  while (await next.worker.drain()) { /* restore */ }
  expect((await resolveChat({ jid: id })).agentState).toBe("idle");
});

it("C6 records a revocation timestamp and identifies the placeholder to the panel", async () => {
  await boot();
  const m = message(jid());
  const timestampMs = Date.now() - 60_000;
  await socket().emit({ type: "revoke", jid: m.jid, messageId: m.messageId, timestampMs });
  expect(await readThread((await resolveChat({ jid: m.jid })).id)).toMatchObject([{
    revokedAt: new Date(timestampMs), sentAt: new Date(timestampMs), text: null,
  }]);
});

it("C7 can open the logout-only session despite a refused pre-key write", async () => {
  const { worker, epoch } = await boot();
  keyIds.push({ type: "creds", keyId: "me" });
  const initial = await databaseAuth(epoch);
  initial.state.creds.me = { id: jid(), name: "fixture" };
  await initial.save();
  await initial.finish();
  expect(await requestDisconnect()).toBe("requested");
  await worker.stop();
  const transport = new FakeTransport();
  const next = new WhatsAppWorker(async newEpoch => {
    const failure = vi.fn();
    const state = await databaseAuth(newEpoch, failure);
    expect(state.state.creds.me?.id).toBe(initial.state.creds.me?.id);
    // socket.js catches initialization failure before it emits open.
    await expect(state.state.keys.set({ "pre-key": { "1": null } })).rejects.toThrow("WA_DISCONNECT_PENDING");
    await expect(state.save()).rejects.toThrow("WA_DISCONNECT_PENDING");
    await state.finish();
    expect(failure).not.toHaveBeenCalled();
    return transport;
  });
  workers.push(next);
  await next.start();
  await next.control();
  expect(transport.logouts).toBe(1);
  expect((await readConnection()).lastError).toBeNull();
  expect(await db.waAuthKey.count()).toBe(0);
});

it("preserves automation on transport shutdown without logging out or erasing credentials", async () => {
  const { worker, epoch } = await boot();
  const key = { type: "creds", keyId: "me", value: "session" };
  keyIds.push({ type: key.type, keyId: key.keyId });
  await auth.setMany([key], epoch);
  await writeConnection({ agentEnabled: true });
  await worker.stop();
  expect(await readConnection()).toMatchObject({ agentEnabled: true, status: "connecting", leaseOwner: null });
  expect(socket().logouts).toBe(0);
  expect(await auth.get(key.type, key.keyId)).toBe(key.value);
});

it("keeps the worker open and persists the inbound once after a PostgreSQL deadlock", async () => {
  const { worker } = await boot();
  const m = message(jid());
  const record = vi.spyOn(crm, "recordCrmActivity").mockImplementationOnce(async tx => {
    await tx.$executeRaw`DO $$ BEGIN RAISE SQLSTATE '40P01'; END $$`;
  });
  try {
    await socket().emit({ type: "message", message: m });
    expect(record).toHaveBeenCalledTimes(2);
    expect(await worker.heartbeat()).toBe(true);
    expect(await readConnection()).toMatchObject({ status: "open", lastError: null });
    expect(await readThread((await resolveChat({ jid: m.jid })).id)).toHaveLength(1);
  } finally { record.mockRestore(); }
});

it("identity recovery fills an existing PN with a missing phone and never invents a service number", async () => {
  const own = jid();
  const c = await db.waChat.create({ data: { kind: "individual", jid: own, pnJid: own } });
  const service = "0@s.whatsapp.net";
  jids.push(service);
  await resolveChat({ jid: service });
  await boot();
  expect((await db.waChat.findUniqueOrThrow({ where: { id: c.id } })).phoneE164).toBe("+" + own.split("@")[0]);
  expect((await resolveChat({ jid: service })).phoneE164).toBeNull();
});

it("identity recovery keeps the contact name from a history batch without an alias", async () => {
  const { worker } = await boot();
  const lid = jid("lid");
  await socket().emitHistory({ messages: [message(lid)], contacts: [{ id: lid, notify: "Luz" }] });
  while (await worker.drain()) { /* import */ }
  const chat = await resolveChat({ jid: lid });
  expect(chat.pushNameEnc && decrypt(chat.pushNameEnc)).toBe("Luz");
});

it("identity recovery looks up a local device PN when buffered history omitted its mapping", async () => {
  const { worker } = await boot();
  const lid = jid("lid"), pn = jid();
  await socket().emitHistory({ messages: [message(lid)], lidPnMappings: [{ lid, pn }] });
  while (await worker.drain()) { /* import */ }
  expect((await resolveChat({ jid: lid })).pnJid).toBe(pn);
});

it("identity recovery restores the 43 LIDs and one PN on open from 100 local mapping keys, idempotently", async () => {
  const worker = makeWorker();
  expect(await worker.start()).toBe(true);
  await worker.control();
  const epoch = (await readConnection()).leaseEpoch;
  const pairs = Array.from({ length: 50 }, () => ({ lid: jid("lid"), pn: jid() }));
  const own = jid();
  const rows = [...pairs.slice(0, 43).map(({ lid }) => ({ jid: lid, lidJid: lid })), { jid: own, pnJid: own }]
    .map(row => ({ ...row, id: randomUUID(), kind: "individual" as const }));
  await db.waChat.createMany({ data: rows });
  const now = Date.now();
  await db.waMessage.createMany({ data: Array.from({ length: 1464 }, (_, i) => ({
    chatId: rows[i % 44].id, fromMe: i >= 780, author: i >= 780 ? "owner_phone" as const : "contact" as const,
    source: "history" as const, kind: "text" as const, waMessageId: randomUUID(), sentAt: new Date(now - i * 1000),
  })) });
  const changes = pairs.flatMap(({ lid, pn }) => {
    const l = lid.split("@")[0], p = pn.split("@")[0];
    return [{ type: "lid-mapping", keyId: p, value: JSON.stringify(l) },
      { type: "lid-mapping", keyId: l + "_reverse", value: JSON.stringify(p) }];
  });
  keyIds.push(...changes.map(({ type, keyId }) => ({ type, keyId })), { type: "creds", keyId: "me" });
  await auth.setMany(changes, epoch);
  expect(await auth.listIds("lid-mapping")).toHaveLength(100);
  expect(await db.waChat.count({ where: { phoneE164: null, pushNameEnc: null, leadId: null } })).toBe(44);
  const session = await databaseAuth(epoch);
  const lookup = vi.spyOn(socket(), "getPNForLID").mockImplementation(async lid => {
    const key = lid.split("@")[0] + "_reverse";
    const stored = await session.state.keys.get("lid-mapping", [key]);
    return stored[key] ? stored[key] + ":0@s.whatsapp.net" : null;
  });
  try {
    await socket().emit({ type: "open", phone: "+" + own.split("@")[0] });
    const recovered = await db.waChat.findMany({ orderBy: { id: "asc" } });
    expect(recovered).toHaveLength(44);
    for (const row of recovered) {
      const pn = row.jid === own ? own : pairs.find(pair => pair.lid === row.jid)!.pn;
      expect(row).toMatchObject({ pnJid: pn, phoneE164: "+" + pn.split("@")[0], pushNameEnc: null, leadId: null });
    }
    await socket().emit({ type: "open" });
    expect(lookup).toHaveBeenCalledTimes(43);
    expect(await db.waChat.findMany({ orderBy: { id: "asc" } })).toEqual(recovered);
    expect(await db.waMessage.count({ where: { source: "history", fromMe: false } })).toBe(780);
    expect(await db.waMessage.count({ where: { source: "history", fromMe: true } })).toBe(684);
  } finally { await session.finish(); }
});

it("identity recovery handles PUSH_NAME across batches before, during and after import without creating contacts", async () => {
  const { worker } = await boot();
  const first = jid("lid"), second = jid("lid"), third = jid("lid");
  await socket().emitHistory({ contacts: [{ id: first, notify: "Uno" }, { id: jid(), name: "Ajeno" }] });
  expect(await db.waHistoryBatch.count()).toBe(0);
  await socket().emitHistory({ messages: [message(first), message(second), message(third)] });
  await socket().emitHistory({ contacts: [{ id: second, notify: "Dos" }] });
  await worker.stop();
  const next = await boot();
  while (await next.worker.drain()) { /* reinicio */ }
  await socket().emitHistory({ contacts: [{ id: third, notify: "Tres" }] });
  while (await next.worker.drain()) { /* PUSH_NAME posterior */ }
  expect(await db.waChat.count()).toBe(3);
  for (const [id, expected] of [[first, "Uno"], [second, "Dos"], [third, "Tres"]]) {
    const chat = await resolveChat({ jid: id });
    expect(decrypt(chat.pushNameEnc!)).toBe(expected);
  }
});

it("identity recovery prioritizes saved over verified and push, including after a device alias merge", async () => {
  const { worker } = await boot();
  const lid = jid("lid"), pn = jid();
  await socket().emitHistory({ messages: [message(lid), message(pn)], contacts: [
    { id: lid, name: "Agenda", notify: "Alias", verifiedName: "Oficial" },
    { id: pn, verifiedName: "Oficial", notify: "Alias" },
  ] });
  while (await worker.drain()) { /* dos hilos */ }
  expect(decrypt((await resolveChat({ jid: pn })).pushNameEnc!)).toBe("Oficial");
  await socket().emit({ type: "identity", identity: { jid: lid.replace("@", ":7@"), altJid: pn.replace("@", ":0@") } });
  expect(await db.waChat.count()).toBe(1);
  await worker.stop();
  await boot();
  await socket().emit({ type: "message", message: { ...message(pn), pushName: "Otro alias" } });
  await socket().emit({ type: "identity", identity: { jid: lid, pushName: "Otro oficial", nameSource: "verified" } });
  const chat = await resolveChat({ jid: pn });
  expect(chat).toMatchObject({ lidJid: lid, pnJid: pn, pushNameSource: "saved" });
  expect(decrypt(chat.pushNameEnc!)).toBe("Agenda");
  expect(await readThread(chat.id)).toHaveLength(3);
});

it.each(["contact", "early", "late", "late-keys"] as const)("identity recovery maps a LID via %s without a new inbound", async source => {
  const { worker } = await boot();
  const lid = jid("lid"), pn = jid();
  const mapping = { jid: lid.replace("@", ":2@"), altJid: pn.replace("@", ":0@") };
  if (source === "early") await socket().emit({ type: "identity", identity: mapping });
  await socket().emitHistory({ messages: [message(lid)], conversations: [
    source === "contact" ? { id: lid, pnJid: mapping.altJid, name: "Guardado" } : { id: lid },
  ] });
  while (await worker.drain()) { /* historial */ }
  if (source === "late") await socket().emit({ type: "identity", identity: mapping });
  if (source === "late-keys") {
    expect((await resolveChat({ jid: lid })).phoneE164).toBeNull();
    await socket().emitHistory({ lidPnMappings: [{ lid, pn }] });
    while (await worker.drain()) { /* sincronización de mapeos sin mensajes */ }
  }
  const chat = await resolveChat({ jid: lid });
  expect(chat).toMatchObject({ pnJid: pn, phoneE164: "+" + pn.split("@")[0] });
  if (source === "contact") expect(decrypt(chat.pushNameEnc!)).toBe("Guardado");
});

it("identity recovery links an active LID to CRM and makes it searchable by phone", async () => {
  const { worker } = await boot();
  const lid = jid("lid"), pn = jid();
  const owner = await db.user.create({ data: { email: randomUUID() + "@example.invalid", role: "platform_admin", passwordHash: "x" } });
  await writeConnection({ ownerUserId: owner.id });
  settingsId = (await db.waAgentSettings.create({ data: {} })).id;
  try {
    await socket().emitHistory({ messages: [message(lid)] });
    while (await worker.drain()) { /* LID sin teléfono */ }
    const chat = await resolveChat({ jid: lid });
    await transitionChat(chat.id, chat.version, { agentMode: "support" });
    expect(await crm.ensureLeadForChat(chat.id)).toBeNull();
    await socket().emitHistory({ lidPnMappings: [{ lid, pn }] });
    while (await worker.drain()) { /* mapeo posterior */ }
    const linked = await resolveChat({ jid: lid });
    expect(linked.leadId).toBeTruthy();
    expect(await crm.ensureLeadForChat(chat.id)).toMatchObject({ leadId: linked.leadId, contactId: linked.contactId });
    expect((await listChats({ q: pn.split("@")[0] })).chats).toMatchObject([{ id: chat.id, phoneE164: linked.phoneE164 }]);
  } finally {
    await db.crmLead.deleteMany({ where: { createdByUserId: owner.id } });
    await writeConnection({ ownerUserId: null });
    await db.user.delete({ where: { id: owner.id } });
  }
});

it("identity recovery bounds each page and leaves unresolved LIDs without a guessed number", async () => {
  const rows = Array.from({ length: 70 }, () => {
    const id = jid("lid");
    return { jid: id, lidJid: id, kind: "individual" as const };
  });
  await db.waChat.createMany({ data: rows });
  const worker = makeWorker();
  await worker.start();
  await worker.control();
  const lookup = vi.spyOn(socket(), "getPNForLID");
  await socket().emit({ type: "open" });
  expect(lookup).toHaveBeenCalledTimes(64);
  while (await worker.drain()) { /* siguiente página */ }
  expect(lookup).toHaveBeenCalledTimes(70);
  expect(await db.waChat.count({ where: { phoneE164: null, pnJid: null } })).toBe(70);
});

it("identity recovery merges the existing PN thread and flags a recycled PN without remapping", async () => {
  const { worker } = await boot();
  const lid = jid("lid"), pn = jid(), newer = jid("lid");
  const original = await resolveChat({ jid: pn });
  for (const id of [pn, lid, newer]) await socket().emit({ type: "message", message: message(id) });
  await socket().emitHistory({ lidPnMappings: [{ lid, pn }] });
  while (await worker.drain()) { /* fusión */ }
  expect(await readThread(original.id)).toHaveLength(2);
  await socket().emitHistory({ lidPnMappings: [{ lid: newer, pn }] });
  while (await worker.drain()) { /* conflicto */ }
  expect(await resolveChat({ jid: newer })).toMatchObject({ pnJid: null, identityConflictAt: expect.any(Date) });
  expect(await resolveChat({ jid: pn })).toMatchObject({ id: original.id, lidJid: lid });
  expect(await db.waMessage.count()).toBe(3);
});
