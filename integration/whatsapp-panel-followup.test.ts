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

const h = vi.hoisted(() => ({ session: null as null | { user: { id: string; role: Role; email: string } } }));
vi.mock("@/auth", () => ({ auth: async () => h.session }));
vi.mock("@/lib/secureApi", async importOriginal =>
  (await import("./whatsapp-panel-harness")).withCapture(await importOriginal()));
installPanelErrorReport();

import { GET as chatGet } from "../src/app/api/admin/whatsapp/chats/[id]/route";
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
const put = (body: unknown) => settingsPut(req("/settings", "PUT", body));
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
  it("sólo en modo soporte: fecha, pendiente de aprobación, sin programar o apagado", async () => {
    await put({ ...base, followUpDays: [3, 7] });
    const c = await chat();
    const next = new Date(Date.now() + 2 * DAY);
    await db.waChat.update({ where: { id: c.id }, data: { agentMode: "support", nextFollowUpAt: next } });
    const followUp = async () => (await (await chatGet(req(`/chats/${c.id}`), params({ id: c.id }))).json()).agent.followUp;
    expect(await followUp()).toEqual({ enabled: true, next: next.toISOString(), pending: false });

    await db.waChat.update({ where: { id: c.id }, data: { nextFollowUpAt: null } });
    expect(await followUp()).toEqual({ enabled: true, next: null, pending: false });
    await proposal(c.id, "followup");
    expect(await followUp()).toEqual({ enabled: true, next: null, pending: true });

    await put({ ...base, followUpDays: [] });
    expect(await followUp()).toEqual({ enabled: false, next: null, pending: false });

    await db.waChat.update({ where: { id: c.id }, data: { agentMode: "sales" } });
    expect(await followUp()).toBeNull();
  });
});
