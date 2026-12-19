// Resumen cifrado por chat: generación incremental por tramos, umbral,
// tope diario, fallos, privacidad, concurrencia con el turno del agente y
// que el agente no pierda hechos que quedaron fuera de su ventana.
// Todo con dobles: ninguna llamada real al proveedor.
import { checkedFake } from "../evals/whatsapp/fakeRequest";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { WaAuthor } from "@prisma/client";

const h = vi.hoisted(() => ({ aborts: [] as string[] }));
// Contar abortos 40P01/40001 antes de reintentar: el orden de bloqueos debe bastar.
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
import { encrypt } from "../src/lib/crypto";
import { excludeChat, resolveChat, transitionChat } from "../src/lib/whatsapp/store/chats";
import { acquire } from "../src/lib/whatsapp/store/connection";
import { databaseNow } from "../src/lib/whatsapp/store/clock";
import { recordMessage } from "../src/lib/whatsapp/store/messages";
import { runNext } from "../src/lib/whatsapp/agent/run";
import { readSummary, runSummary, SUMMARY_FIELDS, type SummaryClient, type SummaryFields } from "../src/lib/whatsapp/agent/summary";
import type { ClaudeClient } from "../src/lib/whatsapp/agent/client";
import type { JudgeClient } from "../src/lib/whatsapp/agent/judge";
import { readSettings, updateSettings } from "../src/lib/whatsapp/panel/settings";
import { chatAgent } from "../src/lib/whatsapp/panel/agent";
import { revoke } from "../src/worker/whatsapp/inbound";

const url = new URL(process.env.DATABASE_URL ?? "postgres://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(url.hostname) || !/^\/[a-z_]*(test|validation)$/.test(url.pathname))
  throw new Error("Isolated local test database required");

type Request = Parameters<SummaryClient>[0];
type Incoming = { de: string; fecha: string; texto: string };
const tokens = { input_tokens: 900, output_tokens: 120, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const empty = () => Object.fromEntries(SUMMARY_FIELDS.map(k => [k, "—"])) as SummaryFields;
function body(request: Request) {
  return JSON.parse(String(request.messages[0].content)) as { ficha_anterior: SummaryFields | null; mensajes_nuevos: Incoming[] };
}
// Resumidor determinista: arrastra lo anterior y anota los hechos del negocio.
function fake(extra: Partial<SummaryFields> = {}): SummaryClient {
  return async request => {
    const { ficha_anterior: previous, mensajes_nuevos: news } = body(request);
    const facts = news.filter(m => m.de === "cliente" && /mesas/.test(m.texto)).map(m => m.texto);
    const fields = { ...empty(), ...previous, ...extra, ultimoTema: news.at(-1)?.texto ?? "—" };
    if (facts.length) fields.negocio = facts.join(" ");
    return { model: "fake", stop_reason: "end_turn", usage: tokens,
      content: [{ type: "text", text: JSON.stringify(fields), citations: null }] };
  };
}
const summarize = vi.fn<SummaryClient>();
const send = vi.fn<ClaudeClient>();
const review = vi.fn<JudgeClient>();
const chats: string[] = [];
let epoch: number, owner: string;
const base = Date.now() - 3 * 86400000;

async function chat() {
  const c = await resolveChat({ jid: "573" + randomInt(100000000, 999999999) + "@s.whatsapp.net" });
  chats.push(c.id);
  await transitionChat(c.id, c.version, { agentMode: "sales" });
  return db.waChat.findUniqueOrThrow({ where: { id: c.id } });
}
// Historial importado: alterna cliente y asistente; el índice fija el orden.
async function history(chatId: string, from: number, count: number, text = (i: number) => "mensaje " + i) {
  const rows = Array.from({ length: count }, (_, k) => {
    const i = from + k;
    const fromMe = i % 2 === 1;
    return { chatId, waMessageId: randomUUID(), fromMe, author: (fromMe ? "agent" : "contact") as WaAuthor,
      source: "history" as const, kind: "text" as const, sentAt: new Date(base + i * 60_000), textEnc: encrypt(text(i)) };
  });
  await db.waMessage.createMany({ data: rows });
  return db.waMessage.findMany({ where: { chatId }, orderBy: [{ sentAt: "asc" }, { id: "asc" }] });
}
const current = (id: string) => db.waChat.findUniqueOrThrow({ where: { id } });
const runs = (chatId: string) => db.waSummaryRun.findMany({ where: { chatId }, orderBy: { startedAt: "asc" } });
// Como el cliente real: la comprobación de cada envío físico va justo antes de enviarlo.
const summaryFake: SummaryClient = async (request, signal, gate) => { await gate?.(); return checkedFake(summarize)(request, signal); };
const summary = () => runSummary(epoch, summaryFake);
const configure = (data: { summariesEnabled?: boolean; summaryDailyLimit?: number }) =>
  db.waAgentSettings.update({ where: { id: "platform" }, data });

async function panelSave(change: { summariesEnabled: boolean }) {
  const s = await readSettings();
  // Lo que manda el formulario: los campos editables, sin la sección de seguimiento.
  const keys = ["agentName", "effort", "maxRunsPerHour", "maxRepliesPerWindow", "loopWindowMinutes", "debounceSeconds",
    "maxDebounceSeconds", "pauseHoursAfterHuman", "businessHours", "dailyBudgetRuns", "markReadOnReply", "approvedFacts",
    "summariesEnabled", "summaryDailyLimit"] as const;
  return updateSettings({ ...Object.fromEntries(keys.map(k => [k, s[k]])), ...change });
}

beforeAll(() => { vi.stubEnv("MESAPAY_SECRET_KEY", randomBytes(32).toString("hex")); });
beforeEach(async () => {
  h.aborts.length = 0;
  summarize.mockReset().mockImplementation(fake());
  send.mockReset().mockResolvedValue({ model: "test", stop_reason: "end_turn", usage: tokens,
    content: [{ type: "text", text: JSON.stringify({ mensajes: ["Hola"] }), citations: null }] });
  review.mockReset().mockResolvedValue({ stop_reason: "end_turn", usage: tokens,
    content: [{ type: "text", text: JSON.stringify({ veredicto: "permitir", motivo: "ninguno" }), citations: null }] });
  owner = (await db.user.create({ data: { email: randomUUID() + "@example.invalid", role: "platform_admin", passwordHash: "unused" } })).id;
  await db.waConnection.create({ data: { ownerUserId: owner, status: "open", desiredState: "connected", agentEnabled: true } });
  await db.waAgentSettings.create({ data: { debounceSeconds: 0, dailyBudgetRuns: 50, summariesEnabled: true,
    businessHours: { start: "00:00", end: "24:00" } } });
  epoch = (await acquire(owner))!;
});
afterEach(async () => {
  await db.waChat.deleteMany({ where: { id: { in: chats.splice(0) } } });
  await db.waConnection.deleteMany({ where: { id: "platform" } });
  await db.waAgentSettings.deleteMany({ where: { id: "platform" } });
  const leads = await db.crmLead.findMany({ where: { createdByUserId: owner }, select: { id: true } });
  await db.crmLead.deleteMany({ where: { id: { in: leads.map(l => l.id) } } });
  await db.rateLimitBucket.deleteMany({});
  await db.user.delete({ where: { id: owner } });
  expect(h.aborts.filter(code => code === "P2034" || code === "40P01")).toEqual([]);
});
afterAll(async () => { vi.unstubAllEnvs(); await db.$disconnect(); });

it("resume por tramos: umbral de 40, cola literal de 20 y sólo lo nuevo en cada actualización", async () => {
  const c = await chat();
  let messages = await history(c.id, 0, 39, i => i === 2 ? "Tengo 12 mesas en Medellín" : "mensaje " + i);
  expect(await summary()).toBe(false);
  messages = await history(c.id, 39, 6);
  expect(await summary()).toBe(true);
  // 45 mensajes: se pliegan los 25 primeros y quedan 20 literales.
  expect(body(summarize.mock.calls[0][0])).toMatchObject({ ficha_anterior: null });
  expect(body(summarize.mock.calls[0][0]).mensajes_nuevos).toHaveLength(25);
  let saved = await current(c.id);
  expect(saved.summaryUpToMessageId).toBe(messages[24].id);
  // Cifrado en reposo: ni el hecho ni la estructura en claro.
  expect(saved.summaryEnc).not.toMatch(/mesas|negocio/);
  expect(readSummary(saved.summaryEnc)?.fields.negocio).toBe("Tengo 12 mesas en Medellín");
  expect(await summary()).toBe(false);
  await history(c.id, 45, 19);
  expect(await summary()).toBe(false);
  messages = await history(c.id, 64, 1);
  expect(await summary()).toBe(true);
  const second = body(summarize.mock.calls[1][0]);
  expect(second.ficha_anterior?.negocio).toBe("Tengo 12 mesas en Medellín");
  expect(second.mensajes_nuevos.map(m => m.texto)).toEqual(Array.from({ length: 20 }, (_, k) => "mensaje " + (25 + k)));
  saved = await current(c.id);
  expect(saved.summaryUpToMessageId).toBe(messages[44].id);
  expect(readSummary(saved.summaryEnc)?.fields.negocio).toBe("Tengo 12 mesas en Medellín");
  expect((await runs(c.id)).map(r => [r.outcome, r.messagesIn, r.inputTokens, r.outputTokens]))
    .toEqual([["updated", 25, 900, 120], ["updated", 20, 900, 120]]);
  // Sin cambiar la versión: un turno en curso no se invalida.
  expect(saved.version).toBe(c.version);
});

it("un historial largo se resume en tramos de 150 hasta dejar la cola", async () => {
  const c = await chat();
  await history(c.id, 0, 400);
  while (await summary());
  expect(summarize.mock.calls.map(([r]) => body(r).mensajes_nuevos.length)).toEqual([150, 150, 80]);
});

it("respeta el interruptor, el tope diario y una hora de espera tras un fallo", async () => {
  const [a, b] = [await chat(), await chat()];
  await history(a.id, 0, 45);
  await history(b.id, 0, 45);
  await configure({ summariesEnabled: false });
  expect(await summary()).toBe(false);
  await configure({ summariesEnabled: true, summaryDailyLimit: 0 });
  expect(await summary()).toBe(false);
  await configure({ summaryDailyLimit: 2 });
  summarize.mockRejectedValueOnce(new Error("boom"));
  expect(await summary()).toBe(true);
  const failed = await db.waSummaryRun.findFirstOrThrow({ where: { chatId: { in: [a.id, b.id] } } });
  expect(failed.outcome).toBe("failed");
  expect((await current(failed.chatId)).summaryEnc).toBeNull();
  // El otro chat sí se resume; el fallido espera y el tope del día se agota.
  expect(await summary()).toBe(true);
  expect(await summary()).toBe(false);
  await configure({ summaryDailyLimit: 10 });
  expect(await summary()).toBe(false);
  // Una respuesta truncada o rechazada también falla sin escribir nada.
  const other = failed.chatId === a.id ? b : a;
  await db.waSummaryRun.updateMany({ where: { chatId: failed.chatId }, data: { startedAt: new Date(base) } });
  summarize.mockResolvedValueOnce({ stop_reason: "refusal", usage: tokens, content: [] });
  expect(await summary()).toBe(true);
  expect((await current(failed.chatId)).summaryEnc).toBeNull();
  expect((await current(other.id)).summaryEnc).not.toBeNull();
});

it("el agente sigue con el hilo si no hay resumen y lo usa cuando existe, sin perder hechos de fuera de su ventana", async () => {
  const run = () => runNext(epoch, checkedFake(send), checkedFake(review), async () => {});
  const turn = async (chatId: string) => {
    await recordMessage({ chatId, fromMe: false, source: "live", waMessageId: randomUUID(), text: "¿Y cómo sería la demo?",
      sentAt: await databaseNow() }, { pauseOnOwner: true, epoch });
    send.mockClear(); review.mockClear();
    expect(await run()).toBe(true);
    const request = send.mock.calls[0][0];
    return { request, context: JSON.stringify(request.messages), judge: JSON.parse(String(review.mock.calls[0][0].messages[0].content)) };
  };
  const a = await chat();
  await history(a.id, 0, 80, i => i === 2 ? "Tengo 12 mesas en Medellín" : "mensaje " + i);
  await configure({ summariesEnabled: false });
  const before = await turn(a.id);
  // Hoy: la ventana de 60 mensajes ya no contiene el dato del negocio.
  expect(before.context).not.toContain("12 mesas");
  expect(before.context).toContain("mensaje 30");

  await configure({ summariesEnabled: true });
  const b = await chat();
  await history(b.id, 0, 80, i => i === 2 ? "Tengo 12 mesas en Medellín" : "mensaje " + i);
  while (await summary());
  const after = await turn(b.id);
  expect(after.request.messages[0]).toMatchObject({ role: "user" });
  expect(String(after.request.messages[0].content)).toMatch(/^\[Resumen automático[\s\S]*"Negocio":"Tengo 12 mesas en Medellín"/);
  // Lo resumido no se repite literalmente; la cola sí.
  expect(after.context).not.toContain("mensaje 30");
  expect(after.context).toContain("mensaje 79");
  // Prefijo cacheado idéntico y el juez ve exactamente lo mismo que sin resumen.
  expect(JSON.stringify([after.request.tools, after.request.system])).toBe(JSON.stringify([before.request.tools, before.request.system]));
  expect(after.judge).toEqual(before.judge);
  expect(JSON.stringify(after.judge)).not.toContain("Resumen");
});

it("borra el resumen al darse de baja, al excluir el chat, al revocar un mensaje y al desactivarlos", async () => {
  const ids: string[] = [];
  for (let n = 0; n < 4; n++) {
    const c = await chat();
    await history(c.id, 0, 45);
    ids.push(c.id);
  }
  while (await summary());
  expect((await db.waChat.findMany({ where: { id: { in: ids }, summaryEnc: { not: null } } })).length).toBe(4);
  const [optOut, excluded, revoked] = ids;
  const target = await current(optOut);
  expect(await transitionChat(optOut, target.version, { agentState: "opted_out" })).toBe(true);
  await excludeChat(excluded);
  const msg = await db.waMessage.findFirstOrThrow({ where: { chatId: revoked, fromMe: false } });
  const jid = (await current(revoked)).jid;
  await revoke(jid, msg.waMessageId, epoch);
  for (const id of [optOut, excluded, revoked]) expect(await current(id)).toMatchObject({ summaryEnc: null, summaryUpToMessageId: null });
  // El panel muestra el último que queda; al desactivar se borran todos.
  expect((await chatAgent(ids[3])).summary?.fields).not.toBeNull();
  await panelSave({ summariesEnabled: false });
  expect(await db.waChat.count({ where: { id: { in: ids }, summaryEnc: { not: null } } })).toBe(0);
  expect((await chatAgent(ids[3])).summary).toBeNull();
  // Un chat dado de baja o excluido no vuelve a resumirse.
  await panelSave({ summariesEnabled: true });
  while (await summary());
  expect((await current(optOut)).summaryEnc).toBeNull();
  expect((await current(excluded)).summaryEnc).toBeNull();
});

it("no guarda tarjetas, teléfonos, claves ni cifras no aprobadas aunque el modelo las devuelva", async () => {
  const c = await chat();
  await history(c.id, 0, 45);
  summarize.mockImplementation(fake({
    quien: "Ana, cel 3001234567, correo ana@cafe.co",
    pendienteCliente: "Enviar la tarjeta 4111 1111 1111 1111. Su clave es Hola123.",
    pendienteNuestro: "Le dijimos que cuesta $150.000. Agendar demo.",
  }));
  expect(await summary()).toBe(true);
  const fields = readSummary((await current(c.id)).summaryEnc)!.fields;
  expect(JSON.stringify(fields)).not.toMatch(/3001234567|ana@cafe|4111|Hola123|150\.000/);
  expect(fields.pendienteNuestro).toContain("Agendar demo.");
});

it("descarta el resultado si durante la llamada se revoca un mensaje, cambia el chat o se desactivan", async () => {
  const c = await chat();
  const messages = await history(c.id, 0, 45);
  const jid = (await current(c.id)).jid;
  summarize.mockImplementationOnce(async request => {
    const target = messages.find(m => !m.fromMe)!;
    await revoke(jid, target.waMessageId, epoch);
    return fake()(request);
  });
  expect(await summary()).toBe(true);
  expect((await runs(c.id)).map(r => r.outcome)).toEqual(["superseded"]);
  expect((await current(c.id)).summaryEnc).toBeNull();

  // Un historial insertado detrás del nuevo cursor también invalida el tramo.
  const d = await chat();
  await history(d.id, 0, 45);
  summarize.mockImplementationOnce(async request => {
    await db.waMessage.create({ data: { chatId: d.id, waMessageId: randomUUID(), fromMe: false, author: "contact",
      source: "history", kind: "text", sentAt: new Date(base + 5 * 60_000 + 1), textEnc: encrypt("tardío") } });
    return fake()(request);
  });
  await db.waSummaryRun.deleteMany({ where: { chatId: c.id } });
  await transitionChat(c.id, (await current(c.id)).version, { agentMode: "off" });
  expect(await summary()).toBe(true);
  expect((await runs(d.id)).map(r => r.outcome)).toEqual(["superseded"]);

  // Apagar en el panel mientras se resume: no se guarda.
  summarize.mockImplementationOnce(async request => {
    await panelSave({ summariesEnabled: false });
    return fake()(request);
  });
  await db.waSummaryRun.deleteMany({ where: { chatId: d.id } });
  expect(await summary()).toBe(true);
  expect((await runs(d.id)).map(r => r.outcome)).toEqual(["superseded"]);
  expect((await current(d.id)).summaryEnc).toBeNull();
});

it("convive con turnos del agente, entrantes y ajustes simultáneos sin interbloqueos", async () => {
  const run = () => runNext(epoch, checkedFake(send), checkedFake(review), async () => {});
  const list: Awaited<ReturnType<typeof chat>>[] = [];
  for (let n = 0; n < 4; n++) {
    const c = await chat();
    await history(c.id, 0, 60 + n);
    list.push(c);
  }
  const live = (chatId: string, text: string) => databaseNow().then(sentAt =>
    recordMessage({ chatId, fromMe: false, source: "live", waMessageId: randomUUID(), text, sentAt }, { pauseOnOwner: true, epoch }));
  // Durante cada resumen llegan mensajes y corre un turno del agente sobre el mismo chat.
  summarize.mockImplementation(async (request, signal) => {
    await Promise.all(list.map(c => live(c.id, "durante")));
    await Promise.all([run(), run()]);
    return fake()(request, signal);
  });
  await Promise.all(list.map(c => live(c.id, "antes")));
  await Promise.all([summary(), summary(), run(), run(), ...list.map(c => live(c.id, "a la vez")), panelSave({ summariesEnabled: true })]);
  for (let i = 0; i < 6 && await summary(); i++);
  const outcomes = await db.waSummaryRun.findMany({ where: { chatId: { in: list.map(c => c.id) } } });
  expect(outcomes.length).toBeGreaterThan(0);
  expect(outcomes.every(r => r.outcome !== null)).toBe(true);
  expect(outcomes.some(r => r.outcome === "updated")).toBe(true);
  // Los entrantes y los turnos se registraron con normalidad.
  expect(await db.waAgentRun.count({ where: { chatId: { in: list.map(c => c.id) } } })).toBeGreaterThan(0);
});
