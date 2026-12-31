// Venta proactiva (etapa 2): programación, propuestas, envío, exclusiones,
// cancelaciones en la misma transacción, autorización y cupo en cada envío
// físico, concurrencia y aislamiento de las respuestas normales. Sin red.
import Anthropic from "@anthropic-ai/sdk";
import { checkedFake } from "../evals/whatsapp/fakeRequest";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";

const h = vi.hoisted(() => ({ aborts: [] as string[] }));
// El barrido lee databaseNow y el panel lee Date. Los dos usan la misma
// fecha de prueba, sin simular los temporizadores ni el arriendo de Postgres.
vi.mock("@/lib/whatsapp/store/clock", () => ({ databaseNow: async () => new Date() }));
vi.mock("@/lib/ai/models/notify", () => ({ deliverAlerts: vi.fn(async () => {}) }));
vi.mock("@/lib/whatsapp/store/retry", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/lib/whatsapp/store/retry")>();
  const { db: client } = await import("../src/lib/db");
  const withConflictRetry: typeof actual.withConflictRetry = async (operation, attempts = 3) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await operation();
      } catch (error) {
        if (actual.isRetryableConflict(error) && !(error instanceof actual.PhoneLockConflict)) {
          const e = error as { code?: string; meta?: { code?: string } };
          h.aborts.push(e.meta?.code ?? e.code ?? "unknown");
        }
        if (attempt >= attempts || !actual.isRetryableConflict(error)) throw error;
      }
    }
  };
  return {
    ...actual, withConflictRetry,
    storeTransaction: ((operation, options) => withConflictRetry(() => client.$transaction(operation, options))) as typeof actual.storeTransaction,
  };
});

import { db } from "../src/lib/db";
import { decrypt } from "../src/lib/crypto";
import { excludeChat, resolveChat, transitionChat } from "../src/lib/whatsapp/store/chats";
import { acquire, release } from "../src/lib/whatsapp/store/connection";
import { databaseNow } from "../src/lib/whatsapp/store/clock";
import { recordMessage } from "../src/lib/whatsapp/store/messages";
import { storeTransaction } from "../src/lib/whatsapp/store/retry";
import { FakeTransport } from "../src/lib/whatsapp/fakeTransport";
import { runNext } from "../src/lib/whatsapp/agent/run";
import { claudeClient, type ClaudeClient } from "../src/lib/whatsapp/agent/client";
import { judgeClient, type JudgeClient } from "../src/lib/whatsapp/agent/judge";
import { updateFollowUpSettings, type SalesInput } from "../src/lib/whatsapp/agent/followUpPolicy";
import { SALES_SENDS_PER_CONTACT } from "../src/lib/whatsapp/agent/salesPolicy";
import { rateLimit } from "../src/lib/rateLimit";
import { approveProposal, rejectProposal } from "../src/lib/whatsapp/panel/proposals";
import { chatAgent } from "../src/lib/whatsapp/panel/agent";
import { setChatMode } from "../src/lib/whatsapp/panel/actions";
import { readSettings, resumeFollowUps, updateSettings } from "../src/lib/whatsapp/panel/settings";
import { acknowledge, recoverSending, sendNext } from "../src/worker/whatsapp/outbound";

const url = new URL(process.env.DATABASE_URL ?? "postgres://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(url.hostname) || !/^\/[a-z_]*(test|validation)$/.test(url.pathname))
  throw new Error("Isolated local test database required");

const tokens = { input_tokens: 11, output_tokens: 32, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const answer = (...mensajes: string[]) => ({ model: "test", stop_reason: "end_turn" as const, usage: tokens,
  content: [{ type: "text" as const, text: JSON.stringify({ mensajes }), citations: null }] });
const allow = () => ({ stop_reason: "end_turn" as const, usage: tokens,
  content: [{ type: "text" as const, text: JSON.stringify({ veredicto: "permitir", motivo: "ninguno" }), citations: null }] });
const send = vi.fn<ClaudeClient>();
const review = vi.fn<JudgeClient>();
// Como los clientes reales: la comprobación de cada envío físico va justo antes.
const agent: ClaudeClient = async (request, signal, gate) => { await gate?.(); return checkedFake(send)(request, signal); };
const judge: JudgeClient = async (request, signal, gate) => { await gate?.(); return checkedFake(review)(request, signal); };
const run = () => runNext(epoch, agent, judge, async () => {});
const chats: string[] = [];
let epoch: number, owner: string;
const day = 86_400_000;
const allDay: SalesInput["windows"] = { days: [1, 2, 3, 4, 5, 6, 7], ranges: [{ start: "00:00", end: "23:59" }] };
const sales = (over: Partial<SalesInput> = {}): SalesInput => ({ enabled: true, acceptRisk: true, opening: true, halfOpen: true,
  days: [2, 5, 12], close: true, closeDay: 30, windows: allDay, dailyCap: 20, spacingMin: 2, spacingMax: 6, ...over });
const enable = async (over: Partial<SalesInput> = {}) => {
  await storeTransaction(tx => updateFollowUpSettings(tx, { sales: sales(over) }));
  await db.waAgentSettings.update({ where: { id: "platform" }, data: { salesEnabledAt: new Date(Date.now() - 60 * day) } });
};
const current = (id: string) => db.waChat.findUniqueOrThrow({ where: { id } });
const outbox = (chatId: string) => db.waOutbox.findMany({ where: { chatId }, include: { agentRun: true }, orderBy: { createdAt: "asc" } });
const jid = () => "573" + randomInt(100000000, 999999999) + "@s.whatsapp.net";

/** Un chat con un mensaje del cliente en el pasado que entra en venta ahora. */
async function prospect(text = "Tengo un restaurante de comida de mar en Cartagena, 14 mesas", ago = day, j = jid()) {
  const c = await resolveChat({ jid: j });
  chats.push(c.id);
  const at = new Date(+await databaseNow() - ago);
  await recordMessage({ chatId: c.id, fromMe: false, source: "history", waMessageId: randomUUID(), text, sentAt: at }, { epoch });
  await transitionChat(c.id, (await current(c.id)).version, { agentMode: "sales" });
  // El disparador de entrada en venta usa clock_timestamp(), ajeno a Vitest.
  return db.waChat.update({ where: { id: c.id }, data: { followUpAnchorAt: new Date() } });
}
/** Racha de silencio ya en curso (sin apertura): ancla anterior al último mensaje. */
async function silent(daysAgo: number, count = 0, ours?: string) {
  const c = await prospect("Tengo un bar en Medellín", daysAgo * day);
  if (ours) await recordMessage({ chatId: c.id, fromMe: true, source: "history", waMessageId: randomUUID(), text: ours,
    sentAt: new Date(+c.lastInboundAt! + 60_000) }, { epoch });
  await db.waChat.update({ where: { id: c.id }, data: { followUpAnchorAt: new Date(+c.lastInboundAt! - 60_000), followUpCount: count, nextFollowUpAt: null } });
  return current(c.id);
}
async function deliver(chatId: string, socket = new FakeTransport()) {
  const row = (await outbox(chatId)).find(r => r.status === "queued")!;
  await db.waOutbox.update({ where: { id: row.id }, data: { notBefore: new Date(+(await databaseNow()) - 5000) } });
  await sendNext(epoch, socket, new AbortController().signal, async () => {});
  if (socket.sent.at(-1)?.messageId === row.waMessageId) await acknowledge(row.waMessageId, epoch);
  return socket;
}
const proposals = async (chatId: string) => (await outbox(chatId)).filter(r => r.status === "proposed");
// Saltar la separación de 2–6 min entre contactos para probar otra regla.
const pastSpacing = async () => {
  const earlier = new Date(Date.now() - 10 * 60_000);
  await db.waAgentRun.updateMany({ where: { chatId: { in: chats }, trigger: "followup" }, data: { startedAt: earlier } });
  await db.waOutbox.updateMany({ where: { chatId: { in: chats }, socketWriteAt: { not: null } }, data: { socketWriteAt: earlier } });
};
const noDeadlocks = () => expect(h.aborts.filter(code => code === "P2034" || code === "40P01")).toEqual([]);

beforeAll(() => { vi.stubEnv("MESAPAY_SECRET_KEY", randomBytes(32).toString("hex")); });
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-15T15:00:00Z") }); // Martes, 10:00 en Bogotá.
  h.aborts.length = 0;
  send.mockReset().mockResolvedValue(answer("Hola, vi que tienes 14 mesas en Cartagena.", "¿Te muestro MESAPAY en una demo de 30 minutos?"));
  review.mockReset().mockResolvedValue(allow());
  owner = (await db.user.create({ data: { email: randomUUID() + "@example.invalid", role: "platform_admin", passwordHash: "unused" } })).id;
  await db.waConnection.create({ data: { ownerUserId: owner, status: "open", desiredState: "connected", agentEnabled: true } });
  await db.waAgentSettings.create({ data: { debounceSeconds: 0, dailyBudgetRuns: 50, businessHours: { start: "00:00", end: "24:00" } } });
  epoch = (await acquire(owner))!;
});
afterEach(async () => {
  vi.useRealTimers();
  await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS wa_test_fail_sales ON "WaAgentRun"');
  await db.waChat.deleteMany({ where: { id: { in: chats.splice(0) } } });
  await db.waConnection.deleteMany({ where: { id: "platform" } });
  await db.waAgentSettings.deleteMany({ where: { id: "platform" } });
  const leads = await db.crmLead.findMany({ where: { createdByUserId: owner }, select: { id: true } });
  await db.crmActivity.deleteMany({ where: { leadId: { in: leads.map(l => l.id) } } });
  await db.crmLead.deleteMany({ where: { id: { in: leads.map(l => l.id) } } });
  await db.rateLimitBucket.deleteMany({});
  await db.user.deleteMany({ where: { OR: [{ id: owner }, { email: { endsWith: "@sales-test.invalid" } }] } });
});
afterAll(async () => { vi.unstubAllEnvs(); await db.$disconnect(); });

it("apagada no programa, no propone y no llama al proveedor", async () => {
  const c = await prospect();
  await silent(40);
  expect(await run()).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(await db.waAgentRun.count({ where: { chatId: { in: chats } } })).toBe(0);
  expect((await current(c.id)).nextFollowUpAt).toBeNull();
  // Encendida pero sin confirmar los riesgos tampoco.
  await expect(storeTransaction(tx => updateFollowUpSettings(tx, { sales: sales({ acceptRisk: undefined }) }))).rejects.toThrow("WA_SALES_RISK_NOT_ACCEPTED");
});

it("apertura al pasar a venta: una propuesta etiquetada, con el operador y el juez de venta", async () => {
  await enable();
  const c = await prospect();
  expect(await run()).toBe(true);
  const [row] = await proposals(c.id);
  expect(row.agentRun).toMatchObject({ trigger: "followup", mode: "sales", followUpKind: "sales_opening" });
  expect(decrypt(row.textEnc!)).toBe("Hola, vi que tienes 14 mesas en Cartagena.\n\n¿Te muestro MESAPAY en una demo de 30 minutos?");
  const request = send.mock.calls[0][0];
  expect(request.tools).toBeUndefined();
  expect(JSON.parse(String(request.messages.at(-1)!.content))).toMatchObject({ modo: "venta", motivo: "venta_apertura" });
  expect(JSON.stringify(review.mock.calls[0][0].system)).toMatch(/contacto de venta programado/);
  // Siempre a Propuestas, aunque el soporte enviara sin aprobación.
  expect(row.idempotencyKey.endsWith(":auto")).toBe(false);
});

it("aprobada se envía en la franja, cuenta el contacto y no repite el mismo día", async () => {
  await enable();
  const c = await prospect();
  await run();
  const [row] = await proposals(c.id);
  await approveProposal(row.id);
  const socket = await deliver(c.id);
  expect(socket.sent).toHaveLength(1);
  expect((await current(c.id)).followUpCount).toBe(1);
  // Aunque el siguiente contacto ya tocara, hoy hubo un mensaje nuestro: se aplaza al día siguiente.
  await pastSpacing();
  await db.waChat.update({ where: { id: c.id }, data: { lastInboundAt: new Date(Date.now() - 6 * 86_400_000),
    followUpAnchorAt: new Date(Date.now() - 7 * 86_400_000) } });
  send.mockClear();
  expect(await run()).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(+(await current(c.id)).nextFollowUpAt!).toBeGreaterThan(Date.now());
});

it("conversación a medias: nuestra pregunta sin respuesta se retoma al día hábil siguiente", async () => {
  await enable();
  const c = await silent(2, 0, "¿Cuántas mesas manejas en un día normal?");
  expect(await run()).toBe(true);
  const [row] = await proposals(c.id);
  expect(row.agentRun?.followUpKind).toBe("sales_half_open");
  expect(JSON.parse(String(send.mock.calls[0][0].messages.at(-1)!.content)).motivo).toBe("venta_a_medias");
});

it("sin respuesta y cierre: tras tres contactos, el cierre deja la nota de lead frío y la racha termina", async () => {
  await enable();
  const c = await silent(31, 3);
  expect(await run()).toBe(true);
  const [row] = await proposals(c.id);
  expect(row.agentRun?.followUpKind).toBe("sales_close");
  await approveProposal(row.id);
  await deliver(c.id);
  const after = await current(c.id);
  expect(after.followUpCount).toBe(4);
  expect(await db.crmActivity.count({ where: { leadId: after.leadId!, meta: { path: ["code"], equals: "sales_cold" } } })).toBe(1);
  expect(await run()).toBe(false);
});

it("con el cierre desactivado la racha termina sin mensaje y deja la nota", async () => {
  await enable({ close: false });
  const c = await silent(31, 3);
  expect(await run()).toBe(false);
  expect(send).not.toHaveBeenCalled();
  const after = await current(c.id);
  expect(after.followUpCount).toBe(4);
  expect(await db.crmActivity.count({ where: { leadId: after.leadId!, meta: { path: ["code"], equals: "sales_cold" } } })).toBe(1);
});

it("nunca a negativas, comercios o usuarios existentes, escalados, en pausa o con conflicto de identidad", async () => {
  await enable();
  const refused = await prospect("No me interesa, gracias");
  const won = await prospect();
  await db.crmLead.update({ where: { id: won.leadId! }, data: { stage: "ganado" } });
  const user = await prospect();
  await db.user.create({ data: { email: randomUUID() + "@sales-test.invalid", passwordHash: "x", role: "operator",
    phone: "(" + user.phoneE164!.slice(3, 6) + ") " + user.phoneE164!.slice(6) } });
  const escalated = await prospect();
  await db.waChat.update({ where: { id: escalated.id }, data: { agentState: "escalated" } });
  const paused = await prospect();
  await db.waChat.update({ where: { id: paused.id }, data: { agentState: "paused_human" } });
  const conflict = await prospect();
  await db.waChat.update({ where: { id: conflict.id }, data: { identityConflictAt: new Date() } });
  for (let i = 0; i < 4; i++) await run();
  expect(send).not.toHaveBeenCalled();
  expect(await db.waOutbox.count({ where: { chatId: { in: chats } } })).toBe(0);
  for (const c of [refused, won, user]) expect((await current(c.id)).followUpCount).toBe(4);
});

it.each([
  ["entrante del cliente", async (id: string) => { await recordMessage({ chatId: id, fromMe: false, source: "live", waMessageId: randomUUID(),
    text: "Hola de nuevo", sentAt: await databaseNow() }, { epoch, pauseOnOwner: true }); }],
  ["baja", async (id: string) => { await transitionChat(id, (await current(id)).version, { agentState: "opted_out" }); }],
  ["exclusión", async (id: string) => { await excludeChat(id); }],
  ["fusión de alias", async (id: string) => {
    const l = await resolveChat({ jid: randomInt(100000000, 999999999) + "@lid" });
    chats.push(l.id);
    await resolveChat({ jid: (await current(id)).jid, altJid: l.jid });
  }],
  ["desactivación", async () => { await storeTransaction(tx => updateFollowUpSettings(tx, { sales: sales({ enabled: false }) })); }],
  ["salida de venta", async (id: string) => { await setChatMode(id, (await current(id)).version, "support"); }],
])("%s cancela en la misma transacción la propuesta de venta pendiente", async (_, event) => {
  await enable();
  const c = await prospect();
  await run();
  const [row] = await proposals(c.id);
  await event(c.id);
  expect(await db.waOutbox.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ status: "cancelled" });
  noDeadlocks();
});

it("aprobar revalida bajo candado: si el cliente ya es comercio, la propuesta se cancela y no se encola", async () => {
  await enable();
  const c = await prospect();
  await run();
  const [row] = await proposals(c.id);
  await db.crmLead.update({ where: { id: c.leadId! }, data: { stage: "ganado" } });
  await expect(approveProposal(row.id)).rejects.toMatchObject({ code: "not_found" });
  expect((await db.waOutbox.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("cancelled");
});

it("control: el SDK simulado sí llega a messages.create sin exclusión", async () => {
  await enable();
  const c = await prospect();
  const create = vi.fn(async () => answer("Hola, ¿te muestro una demo?"));
  const sdk = { apiKey: randomUUID(), beta: { messages: { create } },
    models: { list: async function* () { yield { id: "claude-opus-5-5" }; } } } as unknown as Anthropic;
  await runNext(epoch, claudeClient(sdk), judge, async () => {});
  expect(create).toHaveBeenCalled();
  expect(await proposals(c.id)).toHaveLength(1);
});

it("autorización en cada envío físico: una exclusión durante la consulta del catálogo impide el envío", async () => {
  await enable();
  const c = await prospect();
  const create = vi.fn(async () => answer("Hola"));
  const sdk = { apiKey: randomUUID(), beta: { messages: { create } },
    models: { list: async function* () { await excludeChat(c.id); yield { id: "claude-opus-5-5" }; } } } as unknown as Anthropic;
  await runNext(epoch, claudeClient(sdk), judge, async () => {});
  expect(create).not.toHaveBeenCalled();
  expect(await proposals(c.id)).toEqual([]);
});

it("autorización en cada envío físico del juez: una baja durante su catálogo impide el envío y la propuesta", async () => {
  await enable();
  const c = await prospect();
  const create = vi.fn(async () => allow());
  const sdk = { apiKey: randomUUID(), messages: { create },
    models: { list: async function* () {
      await transitionChat(c.id, (await current(c.id)).version, { agentState: "opted_out" });
      yield { id: "claude-haiku-5-5" };
    } } } as unknown as Anthropic;
  await runNext(epoch, agent, judgeClient(sdk), async () => {});
  expect(send).toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  expect(await proposals(c.id)).toEqual([]);
});

it("cupo atómico de envíos de venta por cuenta: agotado, no hay envío físico", async () => {
  await enable({ dailyCap: 1 });
  const c = await prospect();
  const now = await databaseNow();
  for (let i = 0; i < SALES_SENDS_PER_CONTACT; i++) await rateLimit("wa:sales-sends:" + owner, SALES_SENDS_PER_CONTACT, 86_400,
    { tx: db as unknown as Prisma.TransactionClient, now: new Date(+now - 5 * 3600_000) });
  await run();
  expect(send).not.toHaveBeenCalled();
  expect(await proposals(c.id)).toEqual([]);
});

it("tope y separación al enviar: el segundo contacto espera entre 2 y 6 minutos", async () => {
  await enable();
  const a = await prospect(), b = await prospect();
  await run();
  await pastSpacing();
  await run();
  for (const c of [a, b]) await approveProposal((await proposals(c.id))[0].id);
  const socket = new FakeTransport();
  await deliver(a.id, socket);
  await db.waOutbox.updateMany({ where: { chatId: b.id, status: "queued" }, data: { notBefore: new Date(+(await databaseNow()) - 5000) } });
  await sendNext(epoch, socket, new AbortController().signal, async () => {});
  expect(socket.sent).toHaveLength(1);
  const waiting = (await outbox(b.id)).find(r => r.status === "queued")!;
  const first = (await outbox(a.id)).find(r => r.socketWriteAt)!;
  expect(+waiting.notBefore - +first.socketWriteAt!).toBeGreaterThanOrEqual(2 * 60_000);
  expect(+waiting.notBefore - +first.socketWriteAt!).toBeLessThanOrEqual(6 * 60_000);
});

it.each([
  ["entrante", async (id: string) => { await recordMessage({ chatId: id, fromMe: false, source: "live", waMessageId: randomUUID(),
    text: "Espera, una pregunta", sentAt: await databaseNow() }, { epoch, pauseOnOwner: true }); }],
  ["baja", async (id: string) => { await transitionChat(id, (await current(id)).version, { agentState: "opted_out" }); }],
  ["fusión", async (id: string) => {
    const l = await resolveChat({ jid: randomInt(100000000, 999999999) + "@lid" });
    chats.push(l.id);
    await resolveChat({ jid: (await current(id)).jid, altJid: l.jid });
  }],
  ["apagar y encender", async () => {
    await storeTransaction(tx => updateFollowUpSettings(tx, { sales: sales({ enabled: false }) }));
    await storeTransaction(tx => updateFollowUpSettings(tx, { sales: sales() }));
  }],
  ["cambio a soporte", async (id: string) => { await setChatMode(id, (await current(id)).version, "support"); }],
])("adversarial: %s durante la generación no deja ninguna propuesta", async (_, event) => {
  await enable();
  const c = await prospect();
  send.mockImplementationOnce(async () => { await event(c.id); return answer("Hola, ¿te muestro una demo?"); });
  await run();
  expect(await proposals(c.id)).toEqual([]);
  expect(review).not.toHaveBeenCalled();
  noDeadlocks();
});

it("un fallo de la venta proactiva no afecta a las respuestas normales del agente", async () => {
  await enable();
  await prospect();
  // Cualquier ejecución de venta falla en la base.
  await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION wa_test_fail_sales() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.mode = 'sales' AND NEW.trigger = 'followup' THEN RAISE EXCEPTION 'sales broken'; END IF; RETURN NEW; END $$`);
  await db.$executeRawUnsafe(`CREATE TRIGGER wa_test_fail_sales BEFORE INSERT ON "WaAgentRun" FOR EACH ROW EXECUTE FUNCTION wa_test_fail_sales()`);
  await expect(run()).resolves.toBe(false);
  const other = await prospect();
  await recordMessage({ chatId: other.id, fromMe: false, source: "live", waMessageId: randomUUID(), text: "¿Cómo funciona?",
    sentAt: await databaseNow() }, { epoch, pauseOnOwner: true });
  send.mockResolvedValue(answer("Te cuento cómo funciona."));
  expect(await run()).toBe(true);
  expect((await outbox(other.id)).some(r => r.status === "queued" && r.agentRun?.trigger === "inbound")).toBe(true);
});

it("estrés: reclamos de venta, entrantes, guardado del panel, aprobaciones, fusiones y cambios de modo sin 40P01", async () => {
  await enable();
  const panel = async (round: number) => {
    const s = await readSettings();
    const keys = ["agentName", "effort", "maxRunsPerHour", "maxRepliesPerWindow", "loopWindowMinutes", "debounceSeconds",
      "maxDebounceSeconds", "pauseHoursAfterHuman", "businessHours", "dailyBudgetRuns", "markReadOnReply", "approvedFacts"] as const;
    const stored = Object.fromEntries(Object.entries(s.sales).filter(([k]) => k !== "riskAccepted" && k !== "trigger"));
    return updateSettings({ ...Object.fromEntries(keys.map(k => [k, s[k]])), sales: { ...stored, dailyCap: 10 + round } }).catch(() => undefined);
  };
  for (let round = 0; round < 12; round++) {
    const a = await prospect(), b = await prospect(), c = await prospect();
    const l = await resolveChat({ jid: randomInt(100000000, 999999999) + "@lid" });
    chats.push(l.id);
    await run();
    const pending = (await proposals(a.id))[0];
    await Promise.allSettled([
      run(), run(), panel(round),
      recordMessage({ chatId: b.id, fromMe: false, source: "live", waMessageId: randomUUID(), text: "hola", sentAt: await databaseNow() },
        { epoch, pauseOnOwner: true }),
      pending ? approveProposal(pending.id) : Promise.resolve(),
      resolveChat({ jid: c.jid, altJid: l.jid }),
      setChatMode(b.id, (await current(b.id)).version, "support").catch(() => undefined),
      transitionChat(a.id, (await current(a.id)).version, { agentState: "opted_out" }),
    ]);
  }
  noDeadlocks();
}, 300_000);

it("el seguimiento de soporte sigue igual con la venta activa", async () => {
  await enable();
  await storeTransaction(tx => updateFollowUpSettings(tx, { followUpDays: [1] }));
  const c = await resolveChat({ jid: jid() });
  chats.push(c.id);
  await recordMessage({ chatId: c.id, fromMe: false, source: "history", waMessageId: randomUUID(), text: "Ya imprime",
    sentAt: new Date(Date.now() - 3 * day) }, { epoch });
  await transitionChat(c.id, (await current(c.id)).version, { agentMode: "support" });
  await db.waChat.update({ where: { id: c.id }, data: { followUpAnchorAt: new Date(Date.now() - 3 * day), nextFollowUpAt: null } });
  send.mockResolvedValue(answer("¿Sigue imprimiendo bien la cocina?"));
  expect(await run()).toBe(true);
  const [row] = await outbox(c.id);
  expect(row.agentRun).toMatchObject({ mode: "support", followUpKind: null });
  expect(JSON.parse(String(send.mock.calls[0][0].messages.at(-1)!.content))).toMatchObject({ motivo: "seguimiento" });
  expect(JSON.stringify(review.mock.calls[0][0].system)).not.toMatch(/contacto de venta/);
});

it("sin el disparador ampliado a venta no se programa, no se aprueba ni se envía nada de venta, y Ajustes lo indica", async () => {
  await enable();
  const c = await prospect();
  await run();
  const [pending] = await proposals(c.id);
  // La versión de #685: sólo ancla soporte.
  await db.$executeRawUnsafe('DROP TRIGGER wa_anchor_follow_up ON "WaChat"');
  await db.$executeRawUnsafe(`CREATE TRIGGER wa_anchor_follow_up BEFORE UPDATE OF "agentMode", "agentState", "identityConflictAt" ON "WaChat"
    FOR EACH ROW WHEN (NEW."agentMode" = 'support' AND (OLD."agentMode" <> 'support' OR
      (OLD."agentState" IN ('paused_human', 'escalated', 'opted_out') AND NEW."agentState" NOT IN ('paused_human', 'escalated', 'opted_out')) OR
      (OLD."identityConflictAt" IS NOT NULL AND NEW."identityConflictAt" IS NULL))) EXECUTE FUNCTION wa_anchor_follow_up()`);
  try {
    expect((await readSettings()).sales.trigger).toBe("missing");
    await expect(approveProposal(pending.id)).rejects.toMatchObject({ code: "not_found" });
    expect((await db.waOutbox.findUniqueOrThrow({ where: { id: pending.id } })).status).toBe("cancelled");
    await prospect();
    send.mockClear();
    await run();
    expect(send).not.toHaveBeenCalled();
  } finally {
    await db.$executeRawUnsafe('DROP TRIGGER wa_anchor_follow_up ON "WaChat"');
    await db.$executeRawUnsafe(`CREATE TRIGGER wa_anchor_follow_up BEFORE UPDATE OF "agentMode", "agentState", "identityConflictAt" ON "WaChat"
      FOR EACH ROW WHEN (NEW."agentMode" IN ('support', 'sales') AND (OLD."agentMode" <> NEW."agentMode" OR
        (OLD."agentState" IN ('paused_human', 'escalated', 'opted_out') AND NEW."agentState" NOT IN ('paused_human', 'escalated', 'opted_out')) OR
        (OLD."identityConflictAt" IS NOT NULL AND NEW."identityConflictAt" IS NULL))) EXECUTE FUNCTION wa_anchor_follow_up()`);
  }
  expect((await readSettings()).sales.trigger).toBe("ok");
});

// ── Revisión intermedia de Gemini (B1–B4, M1–M4). Cada caso falla con a0d568db. ──

/** Lo que mandaba el panel de a0d568db al guardar: todos los campos y la venta tal como la leyó. */
async function panelBody(change: Record<string, unknown> = {}) {
  const s = await readSettings();
  const keys = ["agentName", "effort", "maxRunsPerHour", "maxRepliesPerWindow", "loopWindowMinutes", "debounceSeconds",
    "maxDebounceSeconds", "pauseHoursAfterHuman", "businessHours", "dailyBudgetRuns", "markReadOnReply", "approvedFacts"] as const;
  const stored = Object.fromEntries(Object.entries(s.sales).filter(([k]) => k !== "riskAccepted" && k !== "trigger"));
  return { ...Object.fromEntries(keys.map(k => [k, s[k]])), sales: stored, ...change };
}

it("B1 guardar otro ajuste con la venta intacta no cancela ni reprograma nada de venta", async () => {
  await enable();
  // Un contacto futuro ya programado y una propuesta pendiente.
  const later = await silent(1);
  expect(await run()).toBe(false);
  const scheduled = (await current(later.id)).nextFollowUpAt;
  expect(scheduled).not.toBeNull();
  const c = await prospect();
  expect(await run()).toBe(true);
  const [row] = await proposals(c.id);
  const { changed } = await updateSettings(await panelBody({ agentName: "Equipo MESAPAY" }));
  expect(changed).toEqual(["agentName"]);
  expect((await db.waOutbox.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("proposed");
  expect((await current(later.id)).nextFollowUpAt).toEqual(scheduled);
  // También con las franjas en otro orden de claves o de tramos: mismo valor.
  const body = await panelBody();
  const sales = body.sales as { windows: { days: number[]; ranges: { start: string; end: string }[] } };
  sales.windows = { days: [...sales.windows.days].reverse(), ranges: sales.windows.ranges.map(r => ({ end: r.end, start: r.start })) };
  expect((await updateSettings(body)).changed).toEqual([]);
  expect((await db.waOutbox.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("proposed");
});

it("B1 cambiar de verdad las franjas reinicia lo pendiente de venta; con la base vieja, conflicto sin escribir", async () => {
  await enable();
  const c = await prospect();
  await run();
  const [row] = await proposals(c.id);
  const base = (await panelBody()).sales as Record<string, unknown>;
  // Otra pestaña cambió la venta después de que esta la leyera: 409, nada cambia.
  await storeTransaction(tx => updateFollowUpSettings(tx, { sales: sales({ dailyCap: 7 }) }));
  const stale = await panelBody({ sales: { ...base, windows: { days: [2, 3], ranges: [{ start: "09:00", end: "10:00" }] } }, salesBase: base });
  await expect(updateSettings(stale)).rejects.toMatchObject({ code: "settings_conflict" });
  expect((await db.waOutbox.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("proposed");
  // Con la base vigente, el cambio real de franjas cancela la propuesta sin enviar.
  const fresh = (await panelBody()).sales as Record<string, unknown>;
  const { changed } = await updateSettings(await panelBody({ sales: { ...fresh, windows: { days: [2, 3], ranges: [{ start: "09:00", end: "10:00" }] } },
    salesBase: fresh }));
  expect(changed).toEqual(["sales"]);
  expect(await db.waOutbox.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ status: "cancelled", cancelReason: "superseded" });
  // Cambiar sólo el tope no cancela lo pendiente.
  const d = await prospect();
  await enable();
  await pastSpacing();
  expect(await run()).toBe(true);
  const [other] = await proposals(d.id);
  const now = (await panelBody()).sales as Record<string, unknown>;
  expect((await updateSettings(await panelBody({ sales: { ...now, dailyCap: 9 }, salesBase: now }))).changed).toEqual(["sales"]);
  expect((await db.waOutbox.findUniqueOrThrow({ where: { id: other.id } })).status).toBe("proposed");
});

const monToSat = { days: [1, 2, 3, 4, 5, 6], ranges: [{ start: "09:00", end: "17:00" }] };
it.each([
  ["Año Nuevo en Colombia", "2026-12-31T18:23:13.345Z", allDay, "2027-01-02T05:00:00.000Z"],
  ["dos viernes festivos seguidos", "2026-12-18T15:00:00Z", { ...monToSat, days: [5] }, "2027-01-08T14:00:00.000Z"],
  ["domingo excluido", "2027-01-02T18:00:00Z", monToSat, "2027-01-04T14:00:00.000Z"],
  ["fin exacto de la franja", "2026-12-15T22:00:00Z", monToSat, "2026-12-17T14:00:00.000Z"],
  ["día hábil dentro de la franja", "2026-12-15T15:23:13.345Z", monToSat, "2026-12-16T15:23:13.345Z"],
] satisfies [string, string, SalesInput["windows"], string][])("B3 calendario de venta: %s", async (_, now, windows, expected) => {
  vi.setSystemTime(new Date(now));
  await enable({ windows });
  const c = await silent(1); // El segundo día de silencio se cumple mañana a esta hora.
  const plan = { next: expected, kind: "sales_no_reply", inFlight: false };
  expect((await chatAgent(c.id)).sales).toMatchObject(plan);
  expect(await run()).toBe(false);
  expect((await current(c.id)).nextFollowUpAt?.toISOString()).toBe(expected);
  expect((await chatAgent(c.id)).sales).toMatchObject(plan);
  vi.setSystemTime(Date.parse(expected) - 1);
  expect(await run()).toBe(false);
  expect(send).not.toHaveBeenCalled();
  vi.setSystemTime(new Date(expected));
  expect(await run()).toBe(true);
  expect(await proposals(c.id)).toHaveLength(1);
});

it("B3 calendario de venta: si ya escribimos hoy, aplaza hasta el cruce de franjas tras el festivo", async () => {
  vi.setSystemTime(new Date("2026-12-31T18:00:00Z"));
  await enable({ windows: monToSat });
  await db.waAgentSettings.update({ where: { id: "platform" }, data: { businessHours: { start: "10:30", end: "16:00" } } });
  const c = await silent(3);
  await db.waChat.update({ where: { id: c.id }, data: { lastHumanOutAt: new Date() } });
  expect(await run()).toBe(false);
  const next = "2027-01-02T15:30:00.000Z";
  expect((await current(c.id)).nextFollowUpAt?.toISOString()).toBe(next);
  expect((await chatAgent(c.id)).sales?.next).toBe(next);
  expect(send).not.toHaveBeenCalled();
});

it("B3 calendario de venta: la reserva tras un fallo también respeta el festivo", async () => {
  vi.setSystemTime(new Date("2026-12-31T18:00:00Z"));
  await enable({ windows: monToSat });
  const c = await prospect();
  send.mockRejectedValue(new Anthropic.BadRequestError(400, {}, "test", new Headers()));
  expect(await run()).toBe(true);
  expect(await proposals(c.id)).toHaveLength(0);
  const next = "2027-01-02T14:00:00.000Z";
  expect((await current(c.id)).nextFollowUpAt?.toISOString()).toBe(next);
  expect((await chatAgent(c.id)).sales?.next).toBe(next);
});

it("B3 calendario de venta: el límite horario vence fuera de la franja", async () => {
  vi.setSystemTime(new Date("2026-12-31T21:45:00Z"));
  await enable({ windows: monToSat });
  const c = await prospect();
  await db.waAgentSettings.update({ where: { id: "platform" }, data: { maxRunsPerHour: 1 } });
  await db.waAgentRun.create({ data: { chatId: c.id, mode: "sales", trigger: "inbound", chatVersionAtStart: c.version,
    model: "test", startedAt: new Date(Date.now() - 10 * 60_000), outcome: "no_reply" } });
  const next = "2027-01-02T14:00:00.000Z";
  expect((await chatAgent(c.id)).sales?.next).toBe(next);
  expect(await run()).toBe(false);
  expect((await current(c.id)).nextFollowUpAt?.toISOString()).toBe(next);
  expect(send).not.toHaveBeenCalled();
});

it("una propuesta ya aprobada no se envía en festivo ni antes de abrir la franja", async () => {
  vi.setSystemTime(new Date("2026-12-31T18:00:00Z"));
  await enable({ windows: monToSat });
  const c = await prospect();
  expect(await run()).toBe(true);
  const [row] = await proposals(c.id);
  await approveProposal(row.id);
  vi.setSystemTime(new Date("2027-01-01T18:00:00Z"));
  const socket = await deliver(c.id);
  expect(socket.sent).toHaveLength(0);
  const opens = new Date("2027-01-02T14:00:00Z");
  expect(await outbox(c.id)).toMatchObject([{ status: "queued", notBefore: opens, socketWriteAt: null }]);
  vi.setSystemTime(+opens - 1);
  await sendNext(epoch, socket, new AbortController().signal, async () => {});
  expect(socket.sent).toHaveLength(0);
  vi.setSystemTime(opens);
  await sendNext(epoch, socket, new AbortController().signal, async () => {});
  expect(socket.sent.map(m => m.messageId)).toEqual([row.waMessageId]);
});

it("B3 la línea del chat sale de la misma decisión que el barrido", async () => {
  await enable({ dailyCap: 1 });
  // Control: un contacto futuro muestra la fecha que guarda el barrido.
  const later = await silent(1);
  await run();
  const stored = (await current(later.id)).nextFollowUpAt!;
  expect((await chatAgent(later.id)).sales).toMatchObject({ next: stored.toISOString(), kind: "sales_no_reply" });
  // Tope diario alcanzado: la fecha nunca es «ahora», sino cuando el ritmo lo permite.
  const first = await prospect();
  expect(await run()).toBe(true);
  expect(await proposals(first.id)).toHaveLength(1);
  const capped = await prospect();
  const plan = (await chatAgent(capped.id)).sales!;
  expect(plan.next === null || +new Date(plan.next) > Date.now() + 60_000).toBe(true);
  // Propuesta descartada: no se propone otra hasta que el cliente escriba.
  await rejectProposal((await proposals(first.id))[0].id);
  expect((await chatAgent(first.id)).sales).toMatchObject({ next: null, pending: false, inFlight: false });
  // Cliente existente antes del primer barrido: ninguna fecha.
  await enable();
  const won = await prospect();
  await db.crmLead.update({ where: { id: won.leadId! }, data: { stage: "ganado" } });
  expect((await chatAgent(won.id)).sales?.next ?? null).toBeNull();
  // Servicio de IA detenido por errores 4xx: ninguna fecha.
  const fresh = await prospect();
  await db.waAgentSettings.update({ where: { id: "platform" }, data: { followUpBlockedAt: new Date(), followUpApiFailures: 3 } });
  expect((await chatAgent(fresh.id)).sales?.next ?? null).toBeNull();
  expect((await chatAgent(later.id)).sales?.next ?? null).toBeNull();
});

it("B3 sin el disparador ampliado la línea del chat no promete ningún contacto", async () => {
  await enable();
  const c = await prospect();
  await db.$executeRawUnsafe('ALTER TABLE "WaChat" DISABLE TRIGGER wa_anchor_follow_up');
  try {
    expect((await chatAgent(c.id)).sales?.next ?? null).toBeNull();
  } finally {
    await db.$executeRawUnsafe('ALTER TABLE "WaChat" ENABLE TRIGGER wa_anchor_follow_up');
  }
});

it("B4 los pendientes de soporte no cuentan las propuestas de venta; reanudar no las cancela", async () => {
  await enable();
  const c = await prospect();
  await run();
  const [row] = await proposals(c.id);
  const before = await readSettings();
  expect(before).toMatchObject({ pendingFollowUps: 0, pendingSales: 1 });
  await db.waAgentSettings.update({ where: { id: "platform" }, data: { followUpBlockedAt: new Date(), followUpApiFailures: 3 } });
  expect((await readSettings()).followUpApi).toBe("api_4xx");
  const { resumed, settings } = await resumeFollowUps();
  expect(resumed).toBe(true);
  expect(settings).toMatchObject({ followUpApi: "ok", pendingSales: 1 });
  expect((await db.waOutbox.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("proposed");
});

it("M2 aprobar una propuesta de venta revalida la versión del chat, como haría el envío", async () => {
  await enable();
  const c = await prospect();
  await run();
  const [row] = await proposals(c.id);
  // Pausar ya cancela lo propuesto; cualquier otro cambio que suba la versión
  // sin cancelarlo haría que el envío la descartara después de «Aprobada».
  await db.waChat.update({ where: { id: c.id }, data: { version: { increment: 1 } } });
  await expect(approveProposal(row.id)).rejects.toMatchObject({ code: "not_found" });
  expect(await db.waOutbox.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ status: "cancelled", cancelReason: "superseded" });
});

it("M3 tampoco a un comercio con el número en su razón social ni a un contacto de un lead ganado", async () => {
  await enable();
  const legal = await prospect();
  const group = await db.group.create({ data: { slug: "g-" + randomUUID(), name: "Grupo prueba" } });
  try {
    await db.legalEntity.create({ data: { groupId: group.id, name: "Razón social", taxId: "900" + randomInt(100000, 999999),
      phone: "+57 " + legal.phoneE164!.slice(3) } });
    const contact = await prospect();
    const lead = await db.crmLead.create({ data: { name: "Ganado", stage: "ganado", countryCode: "CO", createdVia: "manual",
      assignedToUserId: owner, createdByUserId: owner } });
    await db.crmContact.create({ data: { leadId: lead.id, name: "Dueña", phone: contact.phoneE164 } });
    for (let i = 0; i < 3; i++) await run();
    expect(send).not.toHaveBeenCalled();
    for (const c of [legal, contact]) expect((await current(c.id)).followUpCount).toBe(4);
  } finally {
    await db.group.delete({ where: { id: group.id } });
  }
});

it("también respeta el horario de respuesta del negocio, como el soporte (franja ∩ horario)", async () => {
  await enable();
  // Horario de una hora que empieza dentro de dos horas (hora de Bogotá).
  const local = (offset: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "America/Bogota", hourCycle: "h23",
    hour: "2-digit", minute: "2-digit" }).format(new Date(Date.now() + offset));
  await db.waAgentSettings.update({ where: { id: "platform" },
    data: { businessHours: { start: local(2 * 3600_000), end: local(3 * 3600_000), timeZone: "America/Bogota" } } });
  const c = await prospect();
  expect(await run()).toBe(false);
  expect(send).not.toHaveBeenCalled();
  const next = (await current(c.id)).nextFollowUpAt!;
  expect(+next).toBeGreaterThan(Date.now() + 3600_000);
  expect((await chatAgent(c.id)).sales?.next).toBe(next.toISOString());
});

it.each(["calendar", "toggle", "exclude", "off"] as const)(
  "R24 %s durante el tecleo cancela la venta antes de escribir al socket", async action => {
    await enable();
    const c = await prospect();
    await run();
    const [row] = await proposals(c.id);
    await approveProposal(row.id);
    await db.waOutbox.update({ where: { id: row.id }, data: { notBefore: new Date(0) } });
    const socket = new FakeTransport();
    let pending: number | undefined;
    await sendNext(epoch, socket, new AbortController().signal, async () => {
      pending = (await readSettings()).pendingSales;
      if (action === "exclude") await excludeChat(c.id);
      else if (action === "off") await setChatMode(c.id, (await current(c.id)).version, "off");
      else if (action === "toggle") {
        await storeTransaction(tx => updateFollowUpSettings(tx, { sales: sales({ enabled: false }) }));
        await storeTransaction(tx => updateFollowUpSettings(tx, { sales: sales() }));
      } else {
        const base = (await panelBody()).sales as Record<string, unknown>;
        await updateSettings(await panelBody({ sales: { ...base, opening: false }, salesBase: base }));
      }
    });
    expect(socket.sent).toHaveLength(0);
    expect(pending).toBe(1);
    const after = await db.waOutbox.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.socketWriteAt).toBeNull();
    expect(["cancelled", "uncertain"]).toContain(after.status);
    expect(h.aborts).toEqual([]);
  });

it.each(["approve", "reject"] as const)(
  "R25 %s con dos trabajadores y relevo sin acuse nunca duplica el contacto", async action => {
    await enable();
    const c = await prospect();
    expect((await Promise.all([run(), run()])).filter(Boolean)).toHaveLength(1);
    const [row] = await proposals(c.id);
    await pastSpacing();
    const [result] = await Promise.all([
      action === "approve" ? approveProposal(row.id) : rejectProposal(row.id), run(), run(),
    ]);
    expect(result.chatId).toBe(c.id);
    expect(send).toHaveBeenCalledOnce();
    expect(review).toHaveBeenCalledOnce();
    expect(await outbox(c.id)).toHaveLength(1);
    await db.waOutbox.update({ where: { id: row.id }, data: { notBefore: new Date(0) } });
    const first = new FakeTransport(), second = new FakeTransport();
    const signal = new AbortController().signal;
    const flush = () => Promise.all([first, second].map(socket => sendNext(epoch, socket, signal, async () => {})));
    await flush();
    expect([...first.sent, ...second.sent].map(m => m.messageId)).toEqual(action === "approve" ? [row.waMessageId] : []);
    expect(await release(owner, epoch)).toBe(true);
    const next = await Promise.all([acquire("one"), acquire("two")]);
    expect(next.filter(Boolean)).toHaveLength(1);
    epoch = next.find(Boolean)!;
    await recoverSending(epoch);
    await flush();
    expect([...first.sent, ...second.sent]).toHaveLength(action === "approve" ? 1 : 0);
    if (action === "approve") {
      expect((await outbox(c.id))[0].status).toBe("uncertain");
      await Promise.all([acknowledge(row.waMessageId, epoch), acknowledge(row.waMessageId, epoch)]);
      expect((await outbox(c.id))[0].status).toBe("sent");
      expect(await db.waMessage.count({ where: { chatId: c.id, outboxId: row.id } })).toBe(1);
      expect((await current(c.id)).followUpCount).toBe(1);
    } else expect((await outbox(c.id))[0]).toMatchObject({ status: "cancelled", cancelReason: "rejected" });
    expect(h.aborts).toEqual([]);
  });

it("G2 el chat indica el aplazamiento horario aunque ya se esté dentro de la franja", async () => {
  await enable();
  const c = await prospect();
  const later = new Date(+await databaseNow() + 120_000);
  await db.waChat.update({ where: { id: c.id }, data: { nextFollowUpAt: later } });
  expect(await run()).toBe(false);
  expect((await chatAgent(c.id)).sales).toMatchObject({ inFlight: false, next: later.toISOString() });
});

it("G3 sin cruce de horarios se reintenta, pero el chat no promete fecha", async () => {
  await enable({ windows: { days: [2, 3], ranges: [{ start: "09:30", end: "11:30" }] } });
  await db.waAgentSettings.update({ where: { id: "platform" }, data: { businessHours: { start: "13:00", end: "17:00" } } });
  const c = await prospect();
  expect(await run()).toBe(false);
  expect((await current(c.id)).nextFollowUpAt).not.toBeNull();
  expect(send).not.toHaveBeenCalled();
  expect((await chatAgent(c.id)).sales).toMatchObject({ inFlight: false, next: null });
});
