import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { db } from "../src/lib/db";
import { decrypt, encrypt } from "../src/lib/crypto";
import * as auth from "../src/lib/whatsapp/store/authKeys";
import { acquire, readConnection, release, renew, requestDisconnect, writeConnection } from "../src/lib/whatsapp/store/connection";
import { clearIdentityConflict, excludeChat, includeChat, lockChat, resolveChat, transitionChat } from "../src/lib/whatsapp/store/chats";
import { readThread, recordMessage } from "../src/lib/whatsapp/store/messages";
import {
  approve, cancelQueuedForChat, claimNext, enqueue, markAbandonedUncertain,
  markFailed, markSent, markUncertain, reject,
} from "../src/lib/whatsapp/store/outbox";

const database = new URL(process.env.DATABASE_URL ?? "postgres://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(database.hostname) || !/^\/mesapay_[a-z_]*(?:test|validation)$/.test(database.pathname))
  throw new Error("Isolated local test database required");

const chats = new Set<string>();
const users: string[] = [];
const leads: string[] = [];
const keys: { type: string; keyId: string }[] = [];
let connectionId: string | undefined;

beforeAll(() => { vi.stubEnv("MESAPAY_SECRET_KEY", randomBytes(32).toString("hex")); });
beforeEach(async () => {
  // La cola y la conexión son únicas para la plataforma. No reclamar datos ajenos.
  expect(await db.waChat.count()).toBe(0);
  const connection = await db.waConnection.create({ data: {} });
  connectionId = connection.id;
});
afterEach(async () => {
  await db.waChat.deleteMany({ where: { id: { in: [...chats] } } });
  chats.clear();
  if (keys.length) await auth.deleteMany(keys.splice(0));
  if (connectionId) await db.waConnection.delete({ where: { id: connectionId } });
  connectionId = undefined;
  await db.crmLead.deleteMany({ where: { id: { in: leads.splice(0) } } });
  await db.user.deleteMany({ where: { id: { in: users.splice(0) } } });
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await db.$disconnect();
});

const relative = (ms: number) => new Date(Date.now() + ms);
const number = () => "573" + randomInt(100_000_000, 1_000_000_000) + "@s.whatsapp.net";
const lid = () => randomInt(1_000_000_000, 10_000_000_000) + "@lid";
async function chat(jid = number(), altJid?: string) {
  const row = await resolveChat({ jid, altJid });
  chats.add(row.id);
  return row;
}

function incoming(chatId: string, waMessageId: string = randomUUID()) {
  return { chatId, waMessageId, fromMe: false, source: "live", sentAt: relative(-1000), text: "texto privado del contacto" } as const;
}
function outgoing(chatId: string) {
  return { chatId, idempotencyKey: randomUUID(), author: "agent", text: "respuesta privada" } as const;
}
async function lease() {
  const epoch = await acquire(randomUUID());
  expect(epoch).not.toBeNull();
  return epoch!;
}

it("encrypts pairing data, respects expiration and clears it on connection", async () => {
  expect(await readConnection()).toMatchObject({ status: "disconnected", agentEnabled: false, desiredState: "disconnected" });
  const value = "private-qr-value";
  await writeConnection({ qr: { value, expiresAt: relative(60_000) } });
  expect((await readConnection()).qr).toBe(value);
  expect((await db.waConnection.findUniqueOrThrow({ where: { id: "platform" } })).qrEnc).not.toContain(value);
  await writeConnection({ qr: { value, expiresAt: relative(-1000) } });
  expect((await readConnection()).qr).toBeNull();
  await writeConnection({ status: "open" });
  expect((await db.waConnection.findUniqueOrThrow({ where: { id: "platform" } })).qrEnc).toBeNull();
});

it("grants only one lease, fences its expired owner even before takeover, and increments on reacquisition", async () => {
  const epochs = await Promise.all([acquire("a"), acquire("b")]);
  expect(epochs.filter(e => e !== null)).toHaveLength(1);
  const owner = epochs[0] ? "a" : "b";
  const epoch = (epochs[0] ?? epochs[1])!;
  expect(await renew(owner, epoch)).toBe(true);
  expect(await renew("foreign", epoch)).toBe(false);
  await db.waConnection.update({ where: { id: "platform" }, data: { leaseExpiresAt: relative(-60_000) } });
  expect(await renew(owner, epoch)).toBe(false);
  const next = await acquire("next");
  expect(next).toBe(epoch + 1);
  expect(await renew(owner, epoch)).toBe(false);
  expect(await release(owner, epoch)).toBe(false);
  expect(await release("next", next!)).toBe(true);
  expect(await acquire("next")).toBe(epoch + 2);
});

it("stores arbitrary key types encrypted, lists ids and rolls back a partly executed mixed batch", async () => {
  const types = ["creds", "lid-mapping", "device-list", "tctoken", "message-secret", "future-type"];
  const batch = types.map(type => ({ type, keyId: randomUUID(), value: "private-" + randomUUID() }));
  keys.push(...batch.map(({ type, keyId }) => ({ type, keyId })));
  await auth.setMany(batch);
  for (const { type, keyId, value } of batch) {
    expect(await auth.listIds(type)).toContain(keyId);
    expect(await auth.get(type, keyId)).toBe(value);
    expect((await auth.getMany(type, [keyId])).get(keyId)).toBe(value);
    const raw = await db.waAuthKey.findUniqueOrThrow({ where: { type_keyId: { type, keyId } } });
    expect(raw.valueEnc).not.toContain(value);
  }
  // Índice btree de PostgreSQL: un id aleatorio de 8 KiB supera el tamaño de entrada.
  const tooLarge = { type: "bad", keyId: randomBytes(4096).toString("hex") };
  keys.push(tooLarge);
  await expect(auth.setMany([
    { ...batch[0], value: "replacement" }, { ...batch[1], value: null }, { ...tooLarge, value: "x" },
  ])).rejects.toThrow();
  for (const { type, keyId, value } of batch) expect(await auth.get(type, keyId)).toBe(value);
  await auth.setMany([{ ...batch[0], value: null }]);
  expect(await auth.get(batch[0].type, batch[0].keyId)).toBeNull();
});

it("records one row and one version change on a duplicate live event and keeps previews encrypted and chronological", async () => {
  const c = await chat();
  const event = incoming(c.id);
  const results = await Promise.all([recordMessage(event), recordMessage(event)]);
  expect(results.filter(r => r?.inserted)).toHaveLength(1);
  expect(await db.waMessage.count({ where: { chatId: c.id } })).toBe(1);
  const raw = await db.waMessage.findFirstOrThrow({ where: { chatId: c.id } });
  expect(raw.textEnc).not.toContain(event.text);
  await recordMessage({ ...incoming(c.id), source: "history", sentAt: relative(-60_000), text: "anterior" });
  const updated = await chat(c.jid);
  expect(updated.version).toBe(c.version + 1);
  expect(updated.lastMessagePreviewEnc).not.toContain(event.text);
  expect(decrypt(updated.lastMessagePreviewEnc!)).toBe(event.text);
  expect((await readThread(c.id)).map(m => m.text)).toEqual(["anterior", event.text]);
  expect(await readThread(c.id, 1, raw.id)).toMatchObject([{ text: "anterior" }]);
});

it.each([true, false])("merges both histories, duplicates, CRM and outbox (LID first: %s)", async lidFirst => {
  const user = await db.user.create({ data: { email: randomUUID() + "@example.invalid", role: "platform_admin", passwordHash: "unused" } });
  users.push(user.id);
  const lead = await db.crmLead.create({ data: {
    name: "Fixture", countryCode: "CO", createdVia: "whatsapp", createdByUserId: user.id, assignedToUserId: user.id,
    contacts: { create: { name: "Fixture" } },
  }, include: { contacts: true } });
  leads.push(lead.id);
  const a = await chat(lidFirst ? lid() : number());
  const b = await chat(lidFirst ? number() : lid());
  const [opaque, pn] = lidFirst ? [a, b] : [b, a];
  await transitionChat(opaque.id, opaque.version, { agentMode: "support", leadId: lead.id, contactId: lead.contacts[0].id });
  const queued = await enqueue(outgoing(opaque.id));
  await recordMessage(incoming(a.id, "same"));
  await recordMessage(incoming(a.id, "first"));
  await recordMessage(incoming(b.id, "same"));
  await recordMessage({ ...incoming(b.id, "same"), fromMe: true });
  await recordMessage({ ...incoming(b.id, "last"), sentAt: new Date(), text: "último" });
  const merged = await chat(a.jid, b.jid);
  expect(merged).toMatchObject({
    id: pn.id, pnJid: pn.jid, lidJid: opaque.jid, phoneE164: pn.phoneE164,
    agentMode: "off", leadId: lead.id, contactId: lead.contacts[0].id,
  });
  expect(decrypt(merged.lastMessagePreviewEnc!)).toBe("último");
  expect((await chat(b.jid, a.jid)).id).toBe(merged.id);
  expect((await chat(opaque.jid)).id).toBe(merged.id);
  expect((await chat(pn.jid)).id).toBe(merged.id);
  expect(await db.waChat.findUnique({ where: { id: opaque.id } })).toBeNull();
  expect((await readThread(merged.id)).map(m => m.waMessageId).sort()).toEqual(["first", "last", "same", "same"]);
  expect(await db.waOutbox.findUnique({ where: { id: queued.id } })).toMatchObject({ chatId: merged.id, status: "cancelled" });
});

it("resolves racing aliases once and refuses a contradictory mapping", async () => {
  const opaque = lid(), pn = number();
  const [first, second] = await Promise.all([chat(opaque, pn), chat(pn, opaque)]);
  expect(first.id).toBe(second.id);
  await expect(chat(opaque, number())).rejects.toThrow("WA_IDENTITY_CONFLICT");
  expect((await chat(opaque)).pnJid).toBe(pn);
});

it("purges content, blocks live and history, and carries exclusion through a merge until explicit inclusion", async () => {
  const c = await chat(lid());
  await recordMessage(incoming(c.id));
  const row = await enqueue(outgoing(c.id));
  await Promise.all([excludeChat(c.id), recordMessage(incoming(c.id))]);
  expect(await readThread(c.id)).toEqual([]);
  expect(await db.waMessage.count({ where: { chatId: c.id } })).toBe(0);
  expect(await recordMessage({ ...incoming(c.id), source: "history" })).toBeNull();
  expect(await db.waOutbox.findUnique({ where: { id: row.id } })).toMatchObject({ status: "cancelled", textEnc: null });
  const pn = await chat();
  await recordMessage(incoming(pn.id));
  const merged = await chat(c.jid, pn.jid);
  expect(merged).toMatchObject({ storage: "excluded", agentMode: "off", lastMessagePreviewEnc: null });
  expect(await db.waMessage.count({ where: { chatId: merged.id } })).toBe(0);
  expect(await recordMessage(incoming(merged.id))).toBeNull();
  await expect(enqueue(outgoing(merged.id))).rejects.toThrow("WA_CHAT_UNAVAILABLE");
  await includeChat(merged.id);
  expect(await recordMessage(incoming(merged.id))).toMatchObject({ inserted: true });
  expect(await readThread(merged.id)).toHaveLength(1);
});

it("does not store content for any non-individual JID", async () => {
  for (const jid of ["status@broadcast", randomUUID() + "@g.us", randomUUID() + "@newsletter", randomUUID() + "@broadcast"]) {
    const c = await chat(jid);
    expect(await recordMessage(incoming(c.id))).toBeNull();
    expect(await db.waMessage.count({ where: { chatId: c.id } })).toBe(0);
    await expect(enqueue(outgoing(c.id))).rejects.toThrow("WA_CHAT_UNAVAILABLE");
  }
});

it("accepts only one state transition with the same version", async () => {
  const c = await chat();
  const changes = await Promise.all([
    transitionChat(c.id, c.version, { agentMode: "sales" }),
    transitionChat(c.id, c.version, { agentMode: "support" }),
  ]);
  expect(changes.sort()).toEqual([false, true]);
});

it("enqueues once, denies a stale epoch and grants only one concurrent claim", async () => {
  const c = await chat();
  const old = await acquire("old");
  const data = outgoing(c.id);
  const [row, again] = await Promise.all([enqueue(data), enqueue(data)]);
  expect(again).toMatchObject({ id: row.id, conflict: false });
  expect(await enqueue({ ...data, text: "changed" })).toMatchObject({ id: row.id, conflict: true });
  expect(row.textEnc).not.toContain(data.text);
  expect(row.waMessageId).toBeTruthy();
  await release("old", old!);
  expect(await claimNext(old!)).toBeNull();
  const epoch = await lease();
  expect(await claimNext(old!)).toBeNull();
  const claims = await Promise.all([claimNext(epoch), claimNext(epoch)]);
  const winners = claims.filter(c => c !== null);
  expect(winners).toHaveLength(1);
  expect(winners[0]).toMatchObject({ id: row.id, attempts: 1, leaseEpoch: epoch, text: data.text, waMessageId: row.waMessageId });
  expect(await markSent(winners[0])).toBe(true);
  expect(await claimNext(epoch)).toBeNull();
});

it("gates proposals, cancellation, backoff, retry with the same id and final failure", async () => {
  const { id } = await chat();
  const epoch = await lease();
  const future = await enqueue({ ...outgoing(id), notBefore: relative(120_000) });
  const proposal = await enqueue({ ...outgoing(id), status: "proposed" });
  const rejected = await enqueue({ ...outgoing(id), status: "proposed" });
  expect(await claimNext(epoch)).toBeNull();
  expect(await reject(rejected.id)).toBe(true);
  expect(await approve(rejected.id)).toBe(false);
  expect(await approve(proposal.id)).toBe(true);
  expect(await reject(proposal.id)).toBe(false);
  const first = (await claimNext(epoch))!;
  expect(first.id).toBe(proposal.id);
  const [{ start }] = await db.$queryRaw<{ start: Date }[]>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS start`;
  expect(await markFailed(first, "offline", 2)).toBe(true);
  const row = await db.waOutbox.findUniqueOrThrow({ where: { id: proposal.id } });
  expect(row.status).toBe("queued");
  expect(row.notBefore.getTime()).toBeGreaterThanOrEqual(start.getTime() + 1000);
  await db.waOutbox.update({ where: { id: row.id }, data: { notBefore: relative(-1000) } });
  const last = (await claimNext(epoch))!;
  expect(last).toMatchObject({ waMessageId: first.waMessageId, attempts: 2 });
  expect(await markSent(first)).toBe(false);
  expect(await markFailed(last, "offline", 2)).toBe(true);
  expect(await db.waOutbox.findUnique({ where: { id: last.id } })).toMatchObject({ status: "failed" });
  expect(await cancelQueuedForChat(id, "human")).toBe(1);
  expect(await db.waOutbox.findUnique({ where: { id: future.id } })).toMatchObject({ status: "cancelled" });
  expect(await claimNext(epoch)).toBeNull();
});

it("never reclaims uncertain deliveries and reconciles echoes after a lease change", async () => {
  const c = await chat();
  const old = (await acquire("old"))!;
  await enqueue(outgoing(c.id));
  const first = (await claimNext(old))!;
  expect(await markUncertain(first, "timeout")).toBe(true);
  expect(await claimNext(old)).toBeNull();
  await enqueue(outgoing(c.id));
  const second = (await claimNext(old))!;
  await release("old", old);
  const epoch = await lease();
  expect(await markSent(second)).toBe(false);
  expect(await markAbandonedUncertain(epoch)).toBe(1);
  expect(await claimNext(epoch)).toBeNull();
  const echo = await recordMessage({ ...incoming(c.id, second.waMessageId), fromMe: true });
  expect(echo?.message).toMatchObject({ author: "agent", outboxId: second.id });
  expect(await db.waOutbox.findUnique({ where: { id: second.id } })).toMatchObject({ status: "sent" });
});

it("keeps the original row when learning one missing alias and preserves a pause on merge", async () => {
  const a = await chat(lid());
  const phone = number();
  expect((await chat(phone, a.jid)).id).toBe(a.id);
  expect((await chat(phone)).id).toBe(a.id);

  const pn = await chat();
  const opaque = await chat(lid());
  await transitionChat(pn.id, pn.version, { agentMode: "sales" });
  await transitionChat(opaque.id, opaque.version, { agentMode: "support", agentState: "paused_human", pausedAt: new Date() });
  const pending = await enqueue(outgoing(pn.id));
  const merged = await chat(pn.jid, opaque.jid);
  expect(merged).toMatchObject({ id: pn.id, agentMode: "sales", agentState: "paused_human" });
  expect(await db.waOutbox.findUnique({ where: { id: pending.id } })).toMatchObject({ status: "cancelled" });
});

it("reconciles an echo recorded under the other alias before the pair became known", async () => {
  const pn = await chat();
  const opaque = await chat(lid());
  const epoch = await lease();
  const row = await enqueue(outgoing(opaque.id));
  const claim = (await claimNext(epoch))!;
  await markUncertain(claim, "timeout");
  await recordMessage({ ...incoming(pn.id, row.waMessageId), fromMe: true });
  expect(await readThread(opaque.id)).toMatchObject([{ outboxId: row.id, author: "agent", text: outgoing(opaque.id).text }]);
  expect(await readThread(pn.id)).toHaveLength(0);
  await chat(opaque.jid, pn.jid);
  expect(await readThread(pn.id)).toMatchObject([{ outboxId: row.id, author: "agent" }]);
  expect(await db.waOutbox.findUnique({ where: { id: row.id } })).toMatchObject({ status: "sent" });
});

it.each([true, false])("A3 never reactivates automation over human activity (PN manual: %s)", async pnManual => {
  const pn = await chat(), opaque = await chat(lid());
  const manual = pnManual ? pn : opaque;
  const automated = pnManual ? opaque : pn;
  await recordMessage({ ...incoming(manual.id), fromMe: true });
  await transitionChat(automated.id, automated.version, {
    agentMode: "sales", agentState: "pending", pendingSince: new Date(), replyDueAt: relative(30_000),
  });
  expect(await chat(automated.jid, manual.jid)).toMatchObject({
    agentState: "idle", agentMode: "off", pendingSince: null, replyDueAt: null,
  });
});

it.each(["pending", "running"] as const)("inherits the mode only for an empty PN and clears %s", async agentState => {
  const pn = await chat(), opaque = await chat(lid());
  await transitionChat(opaque.id, opaque.version, { agentMode: "sales", agentState, replyDueAt: new Date() });
  await recordMessage(incoming(opaque.id));
  expect(await chat(pn.jid, opaque.jid)).toMatchObject({ agentMode: "sales", agentState: "idle", replyDueAt: null });
});

it("A4 rewires run and summary pointers, retaining the outbox, agent run and strongest delivery status", async () => {
  const pn = await chat(), opaque = await chat(lid());
  const first = (await recordMessage(incoming(opaque.id, "dup")))!.message;
  const winner = (await recordMessage(incoming(pn.id, "dup")))!.message;
  const run = await db.waAgentRun.create({ data: {
    chatId: opaque.id, trigger: "inbound", mode: "sales", chatVersionAtStart: 0, model: "test", lastInboundMessageId: first.id,
  } });
  // Un resumen sólo puede existir en un chat «resumible» (agente encendido):
  // ambos alias en venta, para que la fusión conserve el modo.
  await db.waChat.updateMany({ where: { id: { in: [pn.id, opaque.id] } }, data: { agentMode: "sales" } });
  await db.waChat.update({ where: { id: opaque.id }, data: { summaryEnc: encrypt("resumen"), summaryUpToMessageId: first.id } });
  const outgoingRow = await enqueue(outgoing(opaque.id));
  await recordMessage({ ...incoming(opaque.id, outgoingRow.waMessageId), fromMe: true });
  await recordMessage({ ...incoming(pn.id, outgoingRow.waMessageId), fromMe: true, status: "read", agentRunId: run.id });
  const merged = await chat(pn.jid, opaque.jid);
  expect(merged.summaryUpToMessageId).toBe(winner.id);
  expect(decrypt(merged.summaryEnc!)).toBe("resumen");
  expect(await db.waAgentRun.findUnique({ where: { id: run.id } })).toMatchObject({ chatId: pn.id, lastInboundMessageId: winner.id });
  const thread = await readThread(pn.id);
  expect(thread).toHaveLength(2);
  expect(thread.find(m => m.fromMe)).toMatchObject({ outboxId: outgoingRow.id, status: "read", agentRunId: run.id });
});

it("requires explicit opt-in and encrypts names and escalation notes", async () => {
  const c = await chat();
  const name = "nombre privado";
  await resolveChat({ jid: c.jid, pushName: name });
  await writeConnection({ displayName: name });
  const row = await db.waConnection.findUniqueOrThrow({ where: { id: "platform" } });
  expect(decrypt(row.displayNameEnc!)).toBe(name);
  expect(await transitionChat(c.id, c.version, { agentState: "opted_out" })).toBe(true);
  const out = await chat(c.jid);
  expect(decrypt(out.pushNameEnc!)).toBe(name);
  expect(out.optedOutAt).toBeInstanceOf(Date);
  expect(await transitionChat(c.id, out.version, { agentState: "idle" })).toBe(false);
  expect(await transitionChat(c.id, out.version, {
    agentState: "escalated", optedOutAt: null, escalationCode: "billing", escalationNote: "nota privada",
  })).toBe(true);
  const updated = await chat(c.jid);
  expect(decrypt(updated.escalationNoteEnc!)).toBe("nota privada");
  expect((await excludeChat(c.id)).escalationNoteEnc).toBeNull();
});

it("rejects a contact of another lead in transitions and during a merge", async () => {
  const user = await db.user.create({ data: { email: randomUUID() + "@example.invalid", role: "platform_admin", passwordHash: "unused" } });
  users.push(user.id);
  const fixture = async () => {
    const lead = await db.crmLead.create({ data: {
      name: "Fixture", countryCode: "CO", createdVia: "whatsapp", createdByUserId: user.id, assignedToUserId: user.id,
      contacts: { create: { name: "Fixture" } },
    }, include: { contacts: true } });
    leads.push(lead.id);
    return lead;
  };
  const a = await fixture(), b = await fixture();
  const pn = await chat(), opaque = await chat(lid());
  const bad = { leadId: a.id, contactId: b.contacts[0].id };
  expect(await transitionChat(pn.id, pn.version, bad)).toBe(false);
  await db.waChat.update({ where: { id: opaque.id }, data: bad });
  expect(await chat(pn.jid, opaque.jid)).toMatchObject({ leadId: a.id, contactId: null });
});

it("uses the database clock when the process clock is wrong", async () => {
  const c = await chat();
  const epoch = await lease();
  const row = await enqueue({ ...outgoing(c.id), notBefore: relative(-60_000) });
  const now = Date.now();
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(now - 86400_000);
    const claim = (await claimNext(epoch))!;
    expect(claim.id).toBe(row.id);
    vi.setSystemTime(now + 86400_000);
    await markFailed(claim, "offline");
    const after = await db.waOutbox.findUniqueOrThrow({ where: { id: row.id } });
    expect(Math.abs(after.notBefore.getTime() - now)).toBeLessThan(60_000);
  } finally { vi.useRealTimers(); }
});

it.each([-1, 1])("claims a default deadline immediately with host skew of %i day", async direction => {
  const c = await chat();
  const epoch = await lease();
  const host = Date.now();
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(host + direction * 86400_000);
    const row = await enqueue(outgoing(c.id));
    expect(Math.abs(row.notBefore.getTime() - host)).toBeLessThan(60_000);
    expect(await claimNext(epoch)).toMatchObject({ id: row.id });
  } finally { vi.useRealTimers(); }
});

it("a panel message pauses once, cancels only the agent and preserves opt-out", async () => {
  const c = await chat();
  const auto = await enqueue(outgoing(c.id));
  const manual = { ...outgoing(c.id), author: "owner_panel" as const };
  await enqueue(manual);
  await enqueue(manual);
  expect(await db.waOutbox.findUnique({ where: { id: auto.id } })).toMatchObject({ status: "cancelled", cancelReason: "owner_panel" });
  const paused = await resolveChat({ jid: c.jid });
  expect(paused).toMatchObject({ version: c.version + 1, agentState: "paused_human", pausedReason: "owner_panel" });
  await transitionChat(c.id, paused.version, { agentState: "opted_out" });
  await enqueue({ ...manual, idempotencyKey: randomUUID() });
  expect((await resolveChat({ jid: c.jid })).agentState).toBe("opted_out");
});

it("T2.11 invalidates a summary when the other alias adds an earlier message", async () => {
  const a = await chat(), b = await chat(lid());
  const cutoff = (await recordMessage(incoming(a.id)))!.message;
  await db.waChat.update({ where: { id: a.id }, data: { summaryEnc: encrypt("old"), summaryUpToMessageId: cutoff.id } });
  await recordMessage({ ...incoming(b.id), sentAt: relative(-60_000) });
  expect(await chat(a.jid, b.jid)).toMatchObject({ summaryEnc: null, summaryUpToMessageId: null });
});

it("acknowledges an identity warning once with the current version without remapping", async () => {
  const c = await chat(number(), lid());
  const marked = await resolveChat({ jid: c.jid, altJid: lid() }, "mark");
  expect(marked.identityConflictAt).not.toBeNull();
  expect(await clearIdentityConflict(c.id, c.version)).toBe(false);
  expect((await Promise.all([1, 2].map(() => clearIdentityConflict(c.id, marked.version)))).sort()).toEqual([false, true]);
  expect(await chat(c.jid)).toMatchObject({ lidJid: c.lidJid, pnJid: c.pnJid, identityConflictAt: null, version: marked.version + 1 });
});

it("rolls back a whole panel exclusion transaction including message deletion", async () => {
  const a = await chat(), b = await chat();
  for (const c of [a, b]) await recordMessage(incoming(c.id));
  await expect(db.$transaction(async tx => {
    for (const c of [a, b]) await excludeChat(c.id, tx);
    expect(await tx.waMessage.count({ where: { chatId: { in: [a.id, b.id] } } })).toBe(0);
    throw new Error("rollback");
  })).rejects.toThrow("rollback");
  for (const c of [a, b]) expect(await readThread(c.id)).toHaveLength(1);
});

it.each(["panel", "merge"])("cancels all proposals and queued automation when opting out by %s", async path => {
  const c = await chat(), other = await chat(lid());
  const items = await Promise.all([enqueue(outgoing(c.id)), enqueue({ ...outgoing(c.id), status: "proposed" }),
    enqueue({ ...outgoing(c.id), author: "owner_panel", status: "proposed" })]);
  const target = path === "panel" ? c : other;
  expect(await transitionChat(target.id, target.version, { agentState: "opted_out" })).toBe(true);
  if (path === "merge") await chat(c.jid, other.jid);
  expect(await db.waOutbox.count({ where: { id: { in: items.map(r => r.id) },
    chatId: c.id, status: "cancelled", cancelReason: "opted_out" } })).toBe(items.length);
});

it("commits an outbox acknowledgment and its thread message together", async () => {
  const c = await chat();
  const row = await enqueue(outgoing(c.id));
  const claim = (await claimNext(await lease()))!;
  expect(await markSent(claim)).toBe(true);
  expect(await readThread(c.id)).toMatchObject([{ outboxId: row.id, author: "agent", text: outgoing(c.id).text }]);
});

it.each(["pairing", "disconnected", "logged_out", "error"] as const)(
  "disarms the agent atomically on %s and cannot re-enable it until open", async status => {
    const epoch = await lease();
    await writeConnection({ status: "open", desiredState: "connected" }, epoch);
    await writeConnection({ agentEnabled: true });
    const c = await chat();
    const reply = await enqueue(outgoing(c.id));
    const closed = await writeConnection({ status, lastError: status === "error" ? "auth_error" : null }, epoch);
    expect(closed.agentEnabled).toBe(false);
    await expect(writeConnection({ agentEnabled: true })).rejects.toThrow("WA_CONNECTION_NOT_OPEN");
    await expect(writeConnection({ agentEnabled: true }, epoch)).rejects.toThrow("WA_CONNECTION_NOT_OPEN");
    await expect(writeConnection({ status: "open", agentEnabled: true })).rejects.toThrow("WA_CONNECTION_NOT_OPEN");
    expect((await writeConnection({ status: "open" }, epoch)).agentEnabled).toBe(false);
    expect(await db.waOutbox.findUnique({ where: { id: reply.id } })).toMatchObject({ status: "cancelled" });
  });

it("serializes re-enabling against disconnect and preserves the order through late opens", async () => {
  const epoch = await lease();
  await writeConnection({ status: "open", desiredState: "connected" }, epoch);
  await writeConnection({ agentEnabled: true });
  await Promise.all([requestDisconnect(), writeConnection({ agentEnabled: true }).catch(error =>
    expect(error.message).toBe("WA_DISCONNECT_PENDING"))]);
  await writeConnection({ status: "open" }, epoch);
  expect(await readConnection()).toMatchObject({ agentEnabled: false, disconnectRequestedAt: expect.any(Date) });
  await expect(writeConnection({ agentEnabled: true })).rejects.toThrow("WA_DISCONNECT_PENDING");
  await expect(writeConnection({ agentEnabled: true }, epoch)).rejects.toThrow("WA_DISCONNECT_PENDING");
  await writeConnection({ status: "disconnected" }, epoch);
  expect(await readConnection()).toMatchObject({ agentEnabled: false, disconnectRequestedAt: null });
});

it("repairs a stale enabled flag even on an already completed disconnect", async () => {
  await db.waConnection.update({ where: { id: "platform" }, data: { agentEnabled: true, lastError: "logout_failed" } });
  expect(await requestDisconnect()).toBe("disconnected");
  expect(await readConnection()).toMatchObject({ agentEnabled: false, lastError: "logout_failed" });
});

it.each(["network_retry", "worker_failed", "auth_failed", null] as const)(
  "retains permission through %s but refuses activation until the socket is open", async lastError => {
    const epoch = await lease();
    const status = lastError && lastError !== "network_retry" ? "error" : "connecting";
    await writeConnection({ status: "open", desiredState: "connected" }, epoch);
    await writeConnection({ agentEnabled: true });
    await writeConnection({ status, lastError }, epoch);
    expect((await writeConnection({ lastHeartbeatAt: new Date() }, epoch)).agentEnabled).toBe(true);
    await expect(writeConnection({ agentEnabled: true })).rejects.toThrow("WA_CONNECTION_NOT_OPEN");
    await expect(writeConnection({ status: "open", agentEnabled: true }, epoch)).rejects.toThrow("WA_CONNECTION_NOT_OPEN");
    await writeConnection({ agentEnabled: false });
    expect((await writeConnection({ status: "open", lastError: null }, epoch)).agentEnabled).toBe(false);
  });

it("uses the panel transaction for connect, terminal shutdown and all cancellation effects", async () => {
  await db.waConnection.update({ where: { id: connectionId! }, data: {
    status: "error", lastError: "auth_retry_exhausted", authFailureCount: 5, authRetryAt: relative(30_000),
  } });
  const connect = { desiredState: "connected", status: "connecting", lastError: null } as const;
  await expect(db.$transaction(async tx => {
    expect(await writeConnection(connect, tx)).toMatchObject({ authFailureCount: 0, authRetryAt: null });
    expect((await tx.waConnection.findUniqueOrThrow({ where: { id: connectionId! } })).status).toBe("connecting");
    throw Error("panel_rollback");
  })).rejects.toThrow("panel_rollback");
  expect(await readConnection()).toMatchObject({ status: "error", authFailureCount: 5, lastError: "auth_retry_exhausted" });
  await db.$transaction(tx => writeConnection(connect, tx));
  const epoch = await lease();
  await writeConnection({ status: "open" }, epoch);
  await db.$transaction(tx => writeConnection({ agentEnabled: true }, tx));
  const row = await enqueue(outgoing((await chat()).id));
  await expect(db.$transaction(async tx => {
    expect((await writeConnection({ status: "logged_out" }, tx)).agentEnabled).toBe(false);
    expect((await tx.waOutbox.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("cancelled");
    throw Error("panel_rollback");
  })).rejects.toThrow("panel_rollback");
  expect(await readConnection()).toMatchObject({ status: "open", agentEnabled: true });
  expect((await db.waOutbox.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("queued");
  await requestDisconnect();
  await expect(db.$transaction(tx => writeConnection(connect, tx))).rejects.toThrow("WA_DISCONNECT_PENDING");
});

// Reproduce las transacciones de la otra rama sin importar el panel ni Next.
// Una fila retenida a mitad del lote hace visible el orden de adquisición
// incluso si PostgreSQL puede ejecutar un UPDATE de doce filas en un instante.
it("serializes 200 panel races against disconnect and global shutdown on twelve pending chats", async () => {
  const prefix = randomUUID();
  const ids = Array.from({ length: 12 }, (_, i) => prefix + String(i).padStart(2, "0"));
  const bulk = ids.slice(0, 10);
  const original = randomUUID();
  const failures: string[] = [];
  await db.waChat.createMany({ data: [...ids].reverse().map(id => ({ id, jid: number(), kind: "individual" as const })) });
  for (const id of ids) chats.add(id);
  const scope = { chatId: { in: ids } };
  const rows = ids.map(chatId => ({ chatId, author: "agent" as const, waMessageId: randomUUID(),
    idempotencyKey: randomUUID(), textEnc: encrypt("pending") }));
  const retry = { ...rows[5], id: original, author: "owner_panel" as const, status: "failed" as const,
    idempotencyKey: randomUUID(), waMessageId: randomUUID() };
  for (let i = 0; i < 200; i++) {
    await db.waConnection.update({ where: { id: connectionId! }, data: {
      status: "open", desiredState: "connected", agentEnabled: true, disconnectRequestedAt: null,
      leaseOwner: prefix, leaseExpiresAt: relative(60_000),
    } });
    await db.waChat.updateMany({ where: { id: { in: ids } }, data: {
      version: i, storage: "full", agentState: "pending", agentMode: "sales", pausedAt: null, pausedReason: null,
    } });
    await db.waOutbox.deleteMany({ where: scope });
    await db.waOutbox.createMany({ data: [...rows, retry] });

    const retrySend = db.$transaction(async tx => {
      const chat = await lockChat(tx, ids[5]);
      if (chat.storage !== "full") return;
      await tx.waOutbox.update({ where: { id: original }, data: { status: "cancelled", cancelReason: "superseded" } });
      await enqueue({ chatId: chat.id, text: "retry", author: "owner_panel", idempotencyKey: randomUUID() }, tx);
    });
    const changeMany = db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "WaChat" WHERE id = ANY(${bulk}::text[]) ORDER BY id FOR UPDATE`;
      if (i % 10 === 0) {
        for (const id of bulk) await excludeChat(id, tx);
      } else {
        await tx.waChat.updateMany({ where: { id: { in: bulk } }, data: { agentMode: "off", agentState: "idle", version: { increment: 1 } } });
        await tx.waOutbox.updateMany({ where: { chatId: { in: bulk }, author: "agent", status: "queued" },
          data: { status: "cancelled", cancelReason: "owner_panel" } });
      }
    });
    const tasks = {
      retrySend, changeMany,
      shutdown: i % 2 ? requestDisconnect() : writeConnection({ agentEnabled: false }),
      setChatMode: transitionChat(ids[10], i, { agentMode: "off" }),
      enqueue: enqueue({ chatId: ids[11], text: "manual", author: "owner_panel", idempotencyKey: randomUUID() }),
    };
    const results = await Promise.allSettled(Object.values(tasks));
    results.forEach((r, n) => {
      if (r.status === "rejected") {
        const code = r.reason.meta?.code ?? (/deadlock detected|40P01/.test(r.reason.message) ? "40P01" : r.reason.code);
        failures.push(Object.keys(tasks)[n] + "/" + (code ?? "unexpected"));
      }
    });
    if (!failures.length) {
      expect(await db.waOutbox.count({ where: { ...scope, author: "agent", status: "queued" } })).toBe(0);
      expect((await readConnection()).agentEnabled).toBe(false);
    }
  }
  console.info("wa:race", JSON.stringify({ iterations: 200, aborted: failures.length,
    causes: Object.fromEntries([...new Set(failures)].map(k => [k, failures.filter(f => f === k).length])) }));
  expect(failures).toEqual([]);
}, 120_000);
