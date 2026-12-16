// Caracterización del seguimiento de soporte (#685, en producción). Fija su
// comportamiento observable con las mismas APIs de origin/main; debe pasar
// igual en origin/main y en esta rama.
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { db } from "../src/lib/db";
import { encrypt } from "../src/lib/crypto";
import { resolveChat, transitionChat } from "../src/lib/whatsapp/store/chats";
import { acquire } from "../src/lib/whatsapp/store/connection";
import { enqueue } from "../src/lib/whatsapp/store/outbox";
import { storeTransaction } from "../src/lib/whatsapp/store/retry";
import { resetFollowUpApiFailures, updateFollowUpSettings } from "../src/lib/whatsapp/agent/followUpPolicy";
import { readSettings, updateSettings } from "../src/lib/whatsapp/panel/settings";
import { runNext } from "../src/lib/whatsapp/agent/run";
import { recordMessage } from "../src/lib/whatsapp/store/messages";
import { checkedFake } from "../evals/whatsapp/fakeRequest";
import type { ClaudeClient } from "../src/lib/whatsapp/agent/client";
import type { JudgeClient } from "../src/lib/whatsapp/agent/judge";

const url = new URL(process.env.DATABASE_URL ?? "postgres://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(url.hostname) || !/^\/[a-z_]*(test|validation)$/.test(url.pathname))
  throw new Error("Isolated local test database required");

const chats: string[] = [];
let owner: string, epoch: number;
const past = new Date(Date.now() - 7 * 86_400_000);

async function chat(mode: "support" | "sales" | "off", jid = "573" + randomInt(100000000, 999999999) + "@s.whatsapp.net") {
  const c = await resolveChat({ jid });
  chats.push(c.id);
  if (mode !== "off") await transitionChat(c.id, c.version, { agentMode: mode });
  await db.waMessage.create({ data: { chatId: c.id, waMessageId: randomUUID(), fromMe: false, author: "contact", source: "history",
    kind: "text", sentAt: past, textEnc: encrypt("hola") } });
  await db.waChat.update({ where: { id: c.id }, data: { followUpAnchorAt: past, nextFollowUpAt: new Date(+past + 86_400_000),
    lastInboundAt: past, lastMessageAt: past } });
  return db.waChat.findUniqueOrThrow({ where: { id: c.id } });
}
async function proposal(chatId: string, trigger: "followup" | "inbound", status: "proposed" | "queued" = "proposed") {
  const run = await db.waAgentRun.create({ data: { chatId, trigger, mode: "support", chatVersionAtStart: 0, model: "m",
    outcome: "replied", finishedAt: new Date() } });
  await enqueue({ chatId, idempotencyKey: "run:" + run.id + ":0", author: "agent", agentRunId: run.id, text: "¿Todo bien?", status });
  return db.waOutbox.findFirstOrThrow({ where: { agentRunId: run.id } });
}
const row = (id: string) => db.waOutbox.findUniqueOrThrow({ where: { id } });
const current = (id: string) => db.waChat.findUniqueOrThrow({ where: { id } });
const save = (followUpDays: number[]) => storeTransaction(tx => updateFollowUpSettings(tx, { followUpDays }));

beforeAll(() => { vi.stubEnv("MESAPAY_SECRET_KEY", randomBytes(32).toString("hex")); });
beforeEach(async () => {
  owner = (await db.user.create({ data: { email: randomUUID() + "@example.invalid", role: "platform_admin", passwordHash: "unused" } })).id;
  await db.waConnection.create({ data: { ownerUserId: owner, status: "open", desiredState: "connected", agentEnabled: true } });
  await db.waAgentSettings.create({ data: { businessHours: { start: "00:00", end: "24:00" } } });
  await save([3]);
  epoch = (await acquire(owner))!;
});
afterEach(async () => {
  await db.waChat.deleteMany({ where: { id: { in: chats.splice(0) } } });
  await db.waConnection.deleteMany({ where: { id: "platform" } });
  await db.waAgentSettings.deleteMany({ where: { id: "platform" } });
  const leads = await db.crmLead.findMany({ where: { createdByUserId: owner }, select: { id: true } });
  await db.crmLead.deleteMany({ where: { id: { in: leads.map(l => l.id) } } });
  await db.user.delete({ where: { id: owner } });
});
afterAll(async () => { vi.unstubAllEnvs(); await db.$disconnect(); });

it("cambiar los intervalos reinicia el silencio de soporte y cancela sólo los seguimientos sin enviar", async () => {
  const support = await chat("support"), sales = await chat("sales"), left = await chat("off");
  const pending = await proposal(support.id, "followup");
  const queued = await proposal(support.id, "followup", "queued");
  const orphan = await proposal(left.id, "followup");
  const reply = await proposal(support.id, "inbound");
  await save([7]);
  const after = await current(support.id);
  expect(+after.followUpAnchorAt).toBeGreaterThan(+past);
  expect(after.nextFollowUpAt).toBeNull();
  expect(await current(sales.id)).toMatchObject({ followUpAnchorAt: past, nextFollowUpAt: new Date(+past + 86_400_000) });
  for (const id of [pending.id, queued.id, orphan.id]) expect(await row(id)).toMatchObject({ status: "cancelled", cancelReason: "superseded" });
  expect((await row(reply.id)).status).toBe("proposed");
});

it("guardar los mismos intervalos no toca nada", async () => {
  const support = await chat("support");
  const pending = await proposal(support.id, "followup");
  await save([3]);
  expect(await current(support.id)).toMatchObject({ followUpAnchorAt: past });
  expect((await row(pending.id)).status).toBe("proposed");
});

it("tras una fusión, cambiar los intervalos cancela la propuesta trasladada al superviviente", async () => {
  const number = "573" + randomInt(100000000, 999999999);
  // Mismo modo en ambos alias: la fusión mantiene el agente y conserva la propuesta.
  const pn = await chat("support", number + "@s.whatsapp.net");
  const lidJid = randomInt(100000000, 999999999) + "@lid";
  const l = await chat("support", lidJid);
  const pending = await proposal(l.id, "followup");
  await resolveChat({ jid: pn.jid, altJid: lidJid });
  expect((await row(pending.id)).chatId).toBe(pn.id);
  await save([7]);
  expect(await row(pending.id)).toMatchObject({ chatId: pn.id, status: "cancelled", cancelReason: "superseded" });
});

it("reanudar tras errores del servicio de IA reinicia el silencio y cancela lo pendiente", async () => {
  const support = await chat("support");
  const pending = await proposal(support.id, "followup");
  await db.waAgentSettings.update({ where: { id: "platform" }, data: { followUpApiFailures: 3, followUpBlockedAt: new Date() } });
  const { count } = await storeTransaction(tx => resetFollowUpApiFailures(tx));
  expect(count).toBe(1);
  expect((await current(support.id)).nextFollowUpAt).toBeNull();
  expect((await row(pending.id)).status).toBe("cancelled");
});

// Lo que manda el formulario de Ajustes de origin/main (sin campos nuevos).
async function panel(followUpDays: number[]) {
  const s = await readSettings();
  const keys = ["agentName", "effort", "maxRunsPerHour", "maxRepliesPerWindow", "loopWindowMinutes", "debounceSeconds",
    "maxDebounceSeconds", "pauseHoursAfterHuman", "businessHours", "dailyBudgetRuns", "markReadOnReply", "approvedFacts"] as const;
  return updateSettings({ ...Object.fromEntries(keys.map(k => [k, s[k]])), followUpDays, confirmAutoSend: true,
    followUpBase: { days: s.followUpDays, needsApproval: s.followUpNeedsApproval } });
}

it("desde el panel: cambiar los intervalos reinicia y cancela igual que la vía directa", async () => {
  const support = await chat("support"), sales = await chat("sales"), left = await chat("off");
  const pending = await proposal(support.id, "followup");
  const orphan = await proposal(left.id, "followup");
  const reply = await proposal(support.id, "inbound");
  await panel([7]);
  expect((await current(support.id)).nextFollowUpAt).toBeNull();
  expect(+(await current(support.id)).followUpAnchorAt).toBeGreaterThan(+past);
  expect(await current(sales.id)).toMatchObject({ followUpAnchorAt: past });
  for (const id of [pending.id, orphan.id]) expect(await row(id)).toMatchObject({ status: "cancelled", cancelReason: "superseded" });
  expect((await row(reply.id)).status).toBe("proposed");
});

it("apagar los seguimientos ([3] → []) también reinicia y cancela lo pendiente, desde el panel y directo", async () => {
  const a = await chat("support");
  const first = await proposal(a.id, "followup");
  await panel([]);
  expect((await row(first.id)).status).toBe("cancelled");
  expect((await current(a.id)).nextFollowUpAt).toBeNull();
  await save([3]);
  const second = await proposal(a.id, "followup");
  await save([]);
  expect((await row(second.id)).status).toBe("cancelled");
});

it("un seguimiento ya escrito al socket no se cancela al cambiar los intervalos", async () => {
  const a = await chat("support");
  const written = await proposal(a.id, "followup", "queued");
  await db.waOutbox.update({ where: { id: written.id }, data: { socketWriteAt: new Date() } });
  await panel([7]);
  expect((await row(written.id)).status).toBe("queued");
});

it("runFollowUp propone el seguimiento aunque el último entrante del cliente esté revocado", async () => {
  const tokens = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const send = vi.fn<ClaudeClient>(async () => ({ model: "t", stop_reason: "end_turn", usage: tokens,
    content: [{ type: "text", text: JSON.stringify({ mensajes: ["¿Sigue imprimiendo bien la cocina?"] }), citations: null }] }));
  const review = vi.fn<JudgeClient>(async () => ({ stop_reason: "end_turn", usage: tokens,
    content: [{ type: "text", text: JSON.stringify({ veredicto: "permitir", motivo: "ninguno" }), citations: null }] }));
  await save([1]);
  const c = await chat("support");
  const revoked = await recordMessage({ chatId: c.id, fromMe: false, source: "history", waMessageId: randomUUID(), text: "olvídalo",
    sentAt: new Date(+past + 60_000) }, { epoch });
  await db.waMessage.update({ where: { id: revoked!.message.id }, data: { revokedAt: new Date(+past + 120_000), textEnc: null } });
  await recordMessage({ chatId: c.id, fromMe: true, source: "history", waMessageId: randomUUID(), text: "Listo, ya quedó.",
    sentAt: new Date(+past + 180_000) }, { epoch });
  await db.waChat.update({ where: { id: c.id }, data: { followUpAnchorAt: past, nextFollowUpAt: null, followUpCount: 0 } });
  expect(await runNext(epoch, checkedFake(send), checkedFake(review), async () => {})).toBe(true);
  const run = await db.waAgentRun.findFirstOrThrow({ where: { chatId: c.id, trigger: "followup" } });
  expect(run.outcome).toBe("replied");
  expect(await db.waOutbox.count({ where: { chatId: c.id, agentRunId: run.id, status: "proposed" } })).toBe(1);
});
