// Panel de WhatsApp, T6: seguimiento proactivo en modo soporte. Ajustes,
// propuestas de seguimiento (por agentRun.trigger) y próximo seguimiento
// en el detalle del chat.
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Role } from "@prisma/client";
import { installPanelErrorReport, panelErrors } from "./whatsapp-panel-harness";
import { db } from "../src/lib/db";
import { resolveChat } from "../src/lib/whatsapp/store/chats";
import { enqueue } from "../src/lib/whatsapp/store/outbox";
import { storeTransaction } from "../src/lib/whatsapp/store/retry";
import { updateFollowUpSettings } from "../src/lib/whatsapp/agent/followUpPolicy";

const h = vi.hoisted(() => ({ session: null as null | { user: { id: string; role: Role; email: string } } }));
vi.mock("@/auth", () => ({ auth: async () => h.session }));
vi.mock("@/lib/secureApi", async importOriginal =>
  (await import("./whatsapp-panel-harness")).withCapture(await importOriginal()));
installPanelErrorReport();

import { GET as chatGet, PATCH as chatPatch } from "../src/app/api/admin/whatsapp/chats/[id]/route";
import { POST as followUpPost } from "../src/app/api/admin/whatsapp/settings/follow-up/route";
import { GET as proposalsGet } from "../src/app/api/admin/whatsapp/proposals/route";
import { POST as proposalPost } from "../src/app/api/admin/whatsapp/proposals/[id]/route";
import { GET as settingsGet, PUT as settingsPut } from "../src/app/api/admin/whatsapp/settings/route";

const database = new URL(process.env.DATABASE_URL ?? "postgres://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(database.hostname) || !/^\/mesapay_[a-z_]*(?:test|validation)$/.test(database.pathname))
  throw new Error("Isolated local test database required");

let owner = "";
const chats = new Set<string>();
const DAY = 86_400_000;

beforeAll(async () => {
  vi.stubEnv("MESAPAY_SECRET_KEY", randomBytes(32).toString("hex"));
  owner = (await db.user.create({ data: { email: `wa-t6-${randomUUID()}@example.test`, passwordHash: "x", role: "platform_admin" } })).id;
  h.session = { user: { id: owner, role: "platform_admin", email: "owner@example.test" } };
});
beforeEach(async () => {
  expect(await db.waChat.count()).toBe(0);
  expect(await db.waConnection.count()).toBe(0);
  await db.waConnection.create({ data: { id: "platform", ownerUserId: owner, status: "open", desiredState: "connected", agentEnabled: true, lastHeartbeatAt: new Date() } });
});
afterEach(async () => {
  await db.waChat.deleteMany({ where: { id: { in: [...chats] } } });
  chats.clear();
  await db.waConnection.deleteMany({ where: { id: "platform" } });
  await db.waAgentSettings.deleteMany({ where: { id: "platform" } });
  await db.auditEvent.deleteMany({ where: { actorUserId: owner } });
  const minute = Math.floor(Date.now() / 60_000);
  const keys = ["bulk", "send"].flatMap(b => [minute - 1, minute, minute + 1].map(m =>
    createHash("sha256").update(`wa-panel:${b}:${owner}:${m}`).digest("hex")));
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
async function chat(name = "Contacto") {
  const row = await resolveChat({ jid: "573" + randomInt(100_000_000, 1_000_000_000) + "@s.whatsapp.net", pushName: name });
  chats.add(row.id);
  return row;
}
const base = {
  agentName: null, effort: "medium", maxRunsPerHour: 6, maxRepliesPerWindow: 4, loopWindowMinutes: 15,
  debounceSeconds: 20, maxDebounceSeconds: 90, pauseHoursAfterHuman: 12,
  businessHours: { start: "07:00", end: "22:00", timeZone: "America/Bogota" },
  dailyBudgetRuns: 300, markReadOnReply: true, approvedFacts: "",
};
const putRaw = (body: unknown) => settingsPut(req("/settings", "PUT", body));
/** Lo que una pestaña recién cargada ve de la sección de seguimiento. */
async function seen() {
  const row = await db.waAgentSettings.findUnique({ where: { id: "platform" } });
  return { days: row?.followUpDays ?? [], needsApproval: row?.followUpNeedsApproval ?? true };
}
/** PUT como el panel: si toca el seguimiento, manda la base que acaba de ver. */
async function put(body: Record<string, unknown>) {
  const touches = "followUpDays" in body || "followUpNeedsApproval" in body;
  return putRaw(touches && !("followUpBase" in body) ? { ...body, followUpBase: await seen() } : body);
}
const stored = () => db.waAgentSettings.findUniqueOrThrow({ where: { id: "platform" } });
/** Una propuesta como las del agente: con su ejecución (trigger «followup» o «inbound»). */
async function proposal(chatId: string, trigger: "followup" | "inbound", text = "¿Cómo te ha ido con MESAPAY?") {
  const run = await db.waAgentRun.create({ data: { chatId, trigger, mode: "support", chatVersionAtStart: 0, model: "m", outcome: "replied", finishedAt: new Date() } });
  return enqueue({ chatId, idempotencyKey: `run:${run.id}:0`, author: "agent", agentRunId: run.id, text, status: "proposed" });
}

describe("ajustes del seguimiento", () => {
  it("por defecto apagado y con aprobación; guarda intervalos en orden, con repetidos", async () => {
    const initial = await (await settingsGet(req("/settings"))).json();
    expect(initial).toMatchObject({ followUpDays: [], followUpNeedsApproval: true });
    // Sin los campos de seguimiento, no cambian.
    expect((await put(base)).status).toBe(200);
    for (const days of [[3], [7, 3, 7], [1, 30, 365], []]) {
      const res = await put({ ...base, followUpDays: days });
      expect(res.status, JSON.stringify(days)).toBe(200);
      expect((await res.json()).followUpDays).toEqual(days);
      expect((await db.waAgentSettings.findUniqueOrThrow({ where: { id: "platform" } })).followUpDays).toEqual(days);
    }
    expect(panelErrors()).toEqual([]);
  });

  it("rechaza 4 intervalos, 0, 366, decimales, texto y campos de solo lectura con el campo marcado", async () => {
    await put({ ...base, followUpDays: [5] });
    for (const bad of [{ followUpDays: [1, 2, 3, 4] }, { followUpDays: [0] }, { followUpDays: [366] }, { followUpDays: [2.5] }, { followUpDays: ["3"] }]) {
      const res = await put({ ...base, ...bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect((await res.json()).fields).toEqual(["followUpDays"]);
    }
    for (const extra of [{ followUpCount: 0 }, { nextFollowUpAt: null }, { extra: 1 }]) {
      expect((await put({ ...base, ...extra })).status, JSON.stringify(extra)).toBe(400);
    }
    expect((await db.waAgentSettings.findUniqueOrThrow({ where: { id: "platform" } })).followUpDays).toEqual([5]);
  });

  it("enviar sin aprobación exige confirmación explícita; volver a pedirla no", async () => {
    const off = await put({ ...base, followUpDays: [3], followUpNeedsApproval: false });
    expect(off.status).toBe(400);
    expect((await off.json()).fields).toEqual(["followUpNeedsApproval"]);
    expect((await db.waAgentSettings.findUniqueOrThrow({ where: { id: "platform" } })).followUpNeedsApproval).toBe(true);
    const confirmed = await put({ ...base, followUpDays: [3], followUpNeedsApproval: false, confirmAutoSend: true });
    expect(confirmed.status).toBe(200);
    expect((await confirmed.json()).followUpNeedsApproval).toBe(false);
    // Ya sin aprobación, guardar otra cosa no vuelve a pedir confirmación.
    expect((await put({ ...base, dailyBudgetRuns: 200, followUpDays: [3], followUpNeedsApproval: false })).status).toBe(200);
    expect((await (await put({ ...base, followUpDays: [3], followUpNeedsApproval: true })).json()).followUpNeedsApproval).toBe(true);
    expect((await put({ ...base, confirmAutoSend: false })).status).toBe(400);
  });
});

describe("propuestas de seguimiento", () => {
  it("se distinguen por el trigger de la ejecución y dicen los días sin mensajes", async () => {
    const [quiet, other] = [await chat("Silencio"), await chat("Normal")];
    await db.waChat.update({ where: { id: quiet.id }, data: { agentMode: "support", lastMessageAt: new Date(Date.now() - 4 * DAY - 3_600_000) } });
    const follow = await proposal(quiet.id, "followup");
    // Una propuesta normal con un texto que «parece» un seguimiento no lo es.
    const normal = await proposal(other.id, "inbound", "Seguimiento: ¿todo bien?");
    const legacy = await enqueue({ chatId: other.id, idempotencyKey: randomUUID(), author: "agent", text: "Sin ejecución", status: "proposed" });
    const { proposals } = await (await proposalsGet(req("/proposals"))).json();
    const byId = Object.fromEntries(proposals.map((p: { id: string }) => [p.id, p]));
    expect(byId[follow.id]).toMatchObject({ kind: "followup", silenceDays: 4 });
    expect(byId[normal.id]).toMatchObject({ kind: "reply", silenceDays: null });
    expect(byId[legacy.id]).toMatchObject({ kind: "reply", silenceDays: null });
  });

  it("aprobar un seguimiento lo encola; descartarlo lo cancela como rechazado", async () => {
    const c = await chat();
    await db.waChat.update({ where: { id: c.id }, data: { agentMode: "support", lastMessageAt: new Date(Date.now() - 3 * DAY) } });
    const a = await proposal(c.id, "followup");
    expect((await proposalPost(req(`/proposals/${a.id}`, "POST", { action: "approve" }), params({ id: a.id }))).status).toBe(200);
    expect((await db.waOutbox.findUniqueOrThrow({ where: { id: a.id } })).status).toBe("queued");

    const b = await proposal(c.id, "followup");
    expect((await proposalPost(req(`/proposals/${b.id}`, "POST", { action: "reject" }), params({ id: b.id }))).status).toBe(200);
    // El agente no vuelve a proponer en este chat hasta otro entrante (cancelReason «rejected» + trigger «followup»).
    expect(await db.waOutbox.findUniqueOrThrow({ where: { id: b.id }, include: { agentRun: { select: { trigger: true } } } }))
      .toMatchObject({ status: "cancelled", cancelReason: "rejected", agentRun: { trigger: "followup" } });
    const edited = await proposal(c.id, "followup");
    expect((await proposalPost(req(`/proposals/${edited.id}`, "POST", { action: "approve", text: "¿Todo bien con la carta?" }), params({ id: edited.id }))).status).toBe(200);
    expect(panelErrors()).toEqual([]);
  });
});

describe("próximo seguimiento en el hilo", () => {
  it("sólo en modo soporte: guardada, calculada, ciclo cerrado, pendiente o apagado", async () => {
    await put({ ...base, followUpDays: [3, 7] });
    const c = await chat();
    // Entrar en soporte fija el ancla (disparador del almacén) y vacía nextFollowUpAt.
    await db.waChat.update({ where: { id: c.id }, data: { agentMode: "support" } });
    const last = new Date(Date.now() - 10 * DAY);
    await db.waChat.update({ where: { id: c.id }, data: { lastMessageAt: last, lastInboundAt: last } });
    await db.waMessage.create({ data: { chatId: c.id, waMessageId: randomUUID(), fromMe: false, author: "contact", kind: "text", sentAt: last, source: "live" } });
    const followUp = async () => (await (await chatGet(req(`/chats/${c.id}`), params({ id: c.id }))).json()).agent.followUp;
    const { followUpAnchorAt } = await db.waChat.findUniqueOrThrow({ where: { id: c.id } });

    // Antes del barrido: la regla del agente (3 días desde el ancla, más reciente que el último mensaje).
    expect(await followUp()).toEqual({ enabled: true, next: new Date(+followUpAnchorAt + 3 * DAY).toISOString(), pending: false, inFlight: false, stopped: false });
    // Con la fecha que guardó el barrido (p. ej. desplazada por límites), esa manda.
    const stored = new Date(Date.now() + 4 * DAY);
    await db.waChat.update({ where: { id: c.id }, data: { nextFollowUpAt: stored } });
    expect((await followUp()).next).toBe(stored.toISOString());

    // Pendiente de aprobación: sin fecha.
    await db.waChat.update({ where: { id: c.id }, data: { nextFollowUpAt: null } });
    const pendingProposal = await proposal(c.id, "followup");
    expect(await followUp()).toEqual({ enabled: true, next: null, pending: true, inFlight: false, stopped: false });
    // Descartado tras el último mensaje del cliente: ciclo cerrado hasta que escriba.
    await proposalPost(req(`/proposals/${pendingProposal.id}`, "POST", { action: "reject" }), params({ id: pendingProposal.id }));
    expect(await followUp()).toEqual({ enabled: true, next: null, pending: false, inFlight: false, stopped: false });

    await put({ ...base, followUpDays: [] });
    expect(await followUp()).toEqual({ enabled: false, next: null, pending: false, inFlight: false, stopped: false });
    await db.waChat.update({ where: { id: c.id }, data: { agentMode: "sales" } });
    expect(await followUp()).toBeNull();
  });
});

describe("seguimientos detenidos por el servicio de IA", () => {
  it("api_4xx se ve en Ajustes y en el hilo; «Reanudar» lo levanta, auditado y con cuerpo estricto", async () => {
    await put({ ...base, followUpDays: [3] });
    const blockedAt = new Date(Date.now() - 3_600_000);
    await db.waAgentSettings.update({ where: { id: "platform" }, data: { followUpApiFailures: 3, followUpBlockedAt: blockedAt } });
    expect(await (await settingsGet(req("/settings"))).json()).toMatchObject({ followUpApi: "api_4xx", followUpBlockedAt: blockedAt.toISOString() });
    const c = await chat();
    await db.waChat.update({ where: { id: c.id }, data: { agentMode: "support" } });
    expect((await (await chatGet(req(`/chats/${c.id}`), params({ id: c.id }))).json()).agent.followUp.stopped).toBe(true);

    for (const bad of [{}, { action: "resume", extra: 1 }, { action: "reset" }]) {
      expect((await followUpPost(req("/settings/follow-up", "POST", bad))).status, JSON.stringify(bad)).toBe(400);
    }
    const res = await followUpPost(req("/settings/follow-up", "POST", { action: "resume" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(await res.json()).toMatchObject({ followUpApi: "ok", followUpBlockedAt: null });
    expect(await db.waAgentSettings.findUniqueOrThrow({ where: { id: "platform" } })).toMatchObject({ followUpApiFailures: 0, followUpBlockedAt: null });
    expect(await db.auditEvent.count({ where: { actorUserId: owner, kind: "whatsapp.followup.resume" } })).toBe(1);
    // Sin nada que reanudar: responde igual y no audita.
    expect((await followUpPost(req("/settings/follow-up", "POST", { action: "resume" }))).status).toBe(200);
    expect(await db.auditEvent.count({ where: { actorUserId: owner, kind: "whatsapp.followup.resume" } })).toBe(1);
  });
});

describe("seguimientos sin el disparador de seguridad", () => {
  it("missing_trigger se ve como problema de instalación y reanudar no lo cambia", async () => {
    await put({ ...base, followUpDays: [3] });
    // Sólo en la base de pruebas aislada: simular una instalación sin el disparador.
    await db.$executeRawUnsafe(`ALTER TABLE "WaChat" DISABLE TRIGGER wa_anchor_follow_up`);
    try {
      expect((await (await settingsGet(req("/settings"))).json()).followUpApi).toBe("missing_trigger");
      const c = await chat();
      await db.waChat.update({ where: { id: c.id }, data: { agentMode: "support" } });
      expect((await (await chatGet(req(`/chats/${c.id}`), params({ id: c.id }))).json()).agent.followUp.stopped).toBe(true);
      const res = await followUpPost(req("/settings/follow-up", "POST", { action: "resume" }));
      expect((await res.json()).followUpApi).toBe("missing_trigger");
    } finally {
      await db.$executeRawUnsafe(`ALTER TABLE "WaChat" ENABLE TRIGGER wa_anchor_follow_up`);
    }
    expect((await (await settingsGet(req("/settings"))).json()).followUpApi).toBe("ok");
  });
});

describe("apagar el seguimiento", () => {
  it("cancela las propuestas de seguimiento pendientes y deja las demás", async () => {
    await put({ ...base, followUpDays: [3, 7] });
    const [a, b] = [await chat("A"), await chat("B")];
    for (const c of [a, b]) await db.waChat.update({ where: { id: c.id }, data: { agentMode: "support", lastMessageAt: new Date(Date.now() - 4 * DAY) } });
    const followA = await proposal(a.id, "followup");
    const followB = await proposal(b.id, "followup");
    const reply = await proposal(b.id, "inbound", "Respuesta normal pendiente");
    expect((await put({ ...base, followUpDays: [] })).status).toBe(200);
    for (const id of [followA.id, followB.id]) {
      // Lo cancela updateFollowUpSettings del agente (el panel no lo duplica).
      expect(await db.waOutbox.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "cancelled", cancelReason: "superseded" });
    }
    expect((await db.waOutbox.findUniqueOrThrow({ where: { id: reply.id } })).status).toBe("proposed");
    const { proposals } = await (await proposalsGet(req("/proposals"))).json();
    expect(proposals.map((p: { id: string }) => p.id)).toEqual([reply.id]);
    expect(panelErrors()).toEqual([]);
  });
});

describe("chat viejo recién pasado a soporte", () => {
  it("no le escribe de inmediato: el próximo seguimiento queda a la primera espera desde hoy", async () => {
    await put({ ...base, followUpDays: [5, 10] });
    const c = await chat("Antiguo");
    const old = new Date(Date.now() - 40 * DAY);
    await db.waChat.update({ where: { id: c.id }, data: { agentMode: "sales", lastMessageAt: old, lastInboundAt: old } });
    await db.waMessage.create({ data: { chatId: c.id, waMessageId: randomUUID(), fromMe: false, author: "contact", kind: "text", sentAt: old, source: "live" } });
    const before = Date.now();
    const { version } = await db.waChat.findUniqueOrThrow({ where: { id: c.id } });
    expect((await chatPatch(req(`/chats/${c.id}`, "PATCH", { action: "mode", version, mode: "support" }), params({ id: c.id }))).status).toBe(200);
    const next = (await (await chatGet(req(`/chats/${c.id}`), params({ id: c.id }))).json()).agent.followUp.next;
    expect(next).not.toBeNull();
    // Desde la entrada en soporte (ahora), no desde el último mensaje de hace 40 días.
    expect(+new Date(next) - before).toBeGreaterThanOrEqual(5 * DAY - 60_000);
    expect(+new Date(next) - Date.now()).toBeLessThanOrEqual(5 * DAY + 60_000);
  });
});

describe("revisión T6 · 1: reencender nunca reactiva el envío automático sin confirmar", () => {
  it("secuencia de la revisión: sin aprobación → apagar → reencender", async () => {
    expect((await put({ ...base, followUpDays: [3], followUpNeedsApproval: false, confirmAutoSend: true })).status).toBe(200);
    expect(await stored()).toMatchObject({ followUpDays: [3], followUpNeedsApproval: false });
    // Apagar restablece la aprobación aunque el cuerpo no la mande.
    expect((await put({ ...base, followUpDays: [] })).status).toBe(200);
    expect(await stored()).toMatchObject({ followUpDays: [], followUpNeedsApproval: true });
    // Reencender: con aprobación (sin diálogo) ...
    expect((await put({ ...base, followUpDays: [5] })).status).toBe(200);
    expect(await stored()).toMatchObject({ followUpDays: [5], followUpNeedsApproval: true });
  });

  it("toda transición hacia «encendido y sin aprobación» exige confirmAutoSend", async () => {
    // Estado antiguo «apagado sin aprobación» (anterior a la regla): reencender exige confirmar.
    // (Por la única vía que escribe estos campos, como haría una versión anterior del panel.)
    await settingsGet(req("/settings"));
    await storeTransaction(tx => updateFollowUpSettings(tx, { followUpDays: [], followUpNeedsApproval: false }));
    const res = await put({ ...base, followUpDays: [5] });
    expect(res.status).toBe(400);
    expect((await res.json()).fields).toEqual(["followUpNeedsApproval"]);
    expect(await stored()).toMatchObject({ followUpDays: [], followUpNeedsApproval: false });
    expect((await put({ ...base, followUpDays: [5], confirmAutoSend: true })).status).toBe(200);
    expect(await stored()).toMatchObject({ followUpDays: [5], followUpNeedsApproval: false });
    // Ya en envío automático: cambiar las esperas no vuelve a pedir confirmación.
    expect((await put({ ...base, followUpDays: [6] })).status).toBe(200);
    // Apagado + aprobación desmarcada en el mismo cuerpo: queda apagado y con aprobación.
    expect((await put({ ...base, followUpDays: [], followUpNeedsApproval: false })).status).toBe(200);
    expect(await stored()).toMatchObject({ followUpDays: [], followUpNeedsApproval: true });
  });
});

describe("revisión T6 · 2: dos pestañas y formularios viejos", () => {
  it("guardar otro ajuste no toca el seguimiento ni cancela nada", async () => {
    await put({ ...base, followUpDays: [3, 7] });
    const c = await chat();
    await db.waChat.update({ where: { id: c.id }, data: { agentMode: "support", lastMessageAt: new Date(Date.now() - 4 * DAY) } });
    const pending = await proposal(c.id, "followup");
    const { followUpAnchorAt } = await db.waChat.findUniqueOrThrow({ where: { id: c.id } });
    // Pestaña vieja que no cambió la sección: no manda los campos de seguimiento.
    expect((await putRaw({ ...base, agentName: "Laura" })).status).toBe(200);
    expect(await stored()).toMatchObject({ agentName: "Laura", followUpDays: [3, 7] });
    expect((await db.waOutbox.findUniqueOrThrow({ where: { id: pending.id } })).status).toBe("proposed");
    expect((await db.waChat.findUniqueOrThrow({ where: { id: c.id } })).followUpAnchorAt).toEqual(followUpAnchorAt);
  });

  it("con una base obsoleta responde 409 y no escribe nada (tampoco los demás campos)", async () => {
    await put({ ...base, followUpDays: [3] });
    const stale = { days: [], needsApproval: true };
    const res = await putRaw({ ...base, agentName: "Otra", followUpDays: [9], followUpBase: stale });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "settings_conflict" });
    expect(await stored()).toMatchObject({ followUpDays: [3], agentName: null });
    // Cambiar la sección sin decir qué se vio: 400 marcando followUpBase.
    const missing = await putRaw({ ...base, followUpDays: [9] });
    expect(missing.status).toBe(400);
    expect((await missing.json()).fields).toEqual(["followUpBase"]);
  });

  it("carrera de dos PUT desde la misma base: uno gana, el otro 409 (20 rondas)", async () => {
    for (let round = 0; round < 20; round++) {
      await put({ ...base, followUpDays: [3] });
      const view = await seen();
      const [a, b] = await Promise.all([
        putRaw({ ...base, followUpDays: [4], followUpBase: view }),
        putRaw({ ...base, followUpDays: [6], followUpBase: view }),
      ]);
      expect([a.status, b.status].sort(), `ronda ${round}`).toEqual([200, 409]);
      const winner = a.status === 200 ? [4] : [6];
      expect((await stored()).followUpDays).toEqual(winner);
    }
    expect(panelErrors()).toEqual([]);
  });
});

describe("revisión T6 · 3: lo que cancelan cambiar las esperas y reanudar", () => {
  it("Ajustes dice cuántos seguimientos pendientes se cancelarían", async () => {
    await put({ ...base, followUpDays: [3] });
    const [a, b] = [await chat("A"), await chat("B")];
    await proposal(a.id, "followup");
    const queued = await proposal(b.id, "followup");
    await db.waOutbox.update({ where: { id: queued.id }, data: { status: "queued" } });
    await proposal(b.id, "inbound", "Respuesta normal");
    expect((await (await settingsGet(req("/settings"))).json()).pendingFollowUps).toBe(2);
    // Al cambiar las esperas el agente los cancela; el recuento vuelve a 0.
    const res = await put({ ...base, followUpDays: [4] });
    expect((await res.json()).pendingFollowUps).toBe(0);
  });
});

describe("revisión T6 · 4: próximo seguimiento con el criterio del barrido", () => {
  async function supportChat() {
    const c = await chat();
    await db.waChat.update({ where: { id: c.id }, data: { agentMode: "support" } });
    const last = new Date(Date.now() - DAY);
    await db.waChat.update({ where: { id: c.id }, data: { lastMessageAt: last, lastInboundAt: last } });
    return c;
  }
  const followUp = async (id: string) => (await (await chatGet(req(`/chats/${id}`), params({ id }))).json()).agent.followUp;

  it("en camino si hay uno en cola, enviándose, con su ejecución abierta o ya vencido; nunca una fecha pasada", async () => {
    await put({ ...base, followUpDays: [3] });
    const c = await supportChat();
    await db.waMessage.create({ data: { chatId: c.id, waMessageId: randomUUID(), fromMe: false, author: "contact", kind: "text", sentAt: new Date(Date.now() - DAY), source: "live" } });
    const out = await proposal(c.id, "followup");
    for (const status of ["queued", "sending"] as const) {
      await db.waOutbox.update({ where: { id: out.id }, data: { status } });
      expect(await followUp(c.id)).toMatchObject({ inFlight: true, pending: false, next: null });
    }
    await db.waOutbox.update({ where: { id: out.id }, data: { status: "sent" } });
    const run = await db.waAgentRun.create({ data: { chatId: c.id, trigger: "followup", mode: "support", chatVersionAtStart: 0, model: "m" } });
    expect(await followUp(c.id)).toMatchObject({ inFlight: true, next: null });
    await db.waAgentRun.update({ where: { id: run.id }, data: { outcome: "replied", finishedAt: new Date() } });
    // Vencido a la espera del barrido (fecha guardada en el pasado).
    await db.waChat.update({ where: { id: c.id }, data: { nextFollowUpAt: new Date(Date.now() - 3_600_000) } });
    expect(await followUp(c.id)).toMatchObject({ inFlight: true, next: null });
    await db.waChat.update({ where: { id: c.id }, data: { nextFollowUpAt: new Date(Date.now() + DAY) } });
    expect((await followUp(c.id)).next).not.toBeNull();
  });

  it("sin fecha si el único mensaje del cliente está revocado o hay otro envío pendiente", async () => {
    await put({ ...base, followUpDays: [3] });
    const c = await supportChat();
    const msg = await db.waMessage.create({ data: { chatId: c.id, waMessageId: randomUUID(), fromMe: false, author: "contact", kind: "text", sentAt: new Date(Date.now() - DAY), source: "live", revokedAt: new Date() } });
    expect(await followUp(c.id)).toMatchObject({ next: null, inFlight: false, pending: false });
    await db.waMessage.update({ where: { id: msg.id }, data: { revokedAt: null } });
    expect((await followUp(c.id)).next).not.toBeNull();
    await enqueue({ chatId: c.id, idempotencyKey: randomUUID(), author: "owner_panel", text: "hola" });
    expect(await followUp(c.id)).toMatchObject({ next: null, inFlight: false });
  });
});
