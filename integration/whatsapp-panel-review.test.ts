// Bloqueantes de la revisión del panel de WhatsApp (T3) y huecos de prueba.
// Basado en la suite de ataques del revisor; cada caso afirma el resultado.
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { installPanelErrorReport } from "./whatsapp-panel-harness";
import { Role } from "@prisma/client";
import { db } from "../src/lib/db";
import { encrypt } from "../src/lib/crypto";
import { excludeChat, resolveChat } from "../src/lib/whatsapp/store/chats";
import { writeConnection } from "../src/lib/whatsapp/store/connection";
import { recordMessage } from "../src/lib/whatsapp/store/messages";
import { enqueue } from "../src/lib/whatsapp/store/outbox";
import * as authKeys from "../src/lib/whatsapp/store/authKeys";

const h = vi.hoisted(() => ({ session: null as null | { user: { id: string; role: Role; email: string } } }));
vi.mock("@/auth", () => ({ auth: async () => h.session }));
vi.mock("@/lib/secureApi", async importOriginal =>
  (await import("./whatsapp-panel-harness")).withCapture(await importOriginal()));
installPanelErrorReport();

import { GET as connectionGet, POST as connectionPost } from "../src/app/api/admin/whatsapp/connection/route";
import { GET as chatsGet, POST as chatsPost } from "../src/app/api/admin/whatsapp/chats/route";
import { GET as chatGet, PATCH as chatPatch } from "../src/app/api/admin/whatsapp/chats/[id]/route";
import { GET as messagesGet, POST as messagesPost } from "../src/app/api/admin/whatsapp/chats/[id]/messages/route";
import { GET as proposalsGet } from "../src/app/api/admin/whatsapp/proposals/route";
import { POST as proposalPost } from "../src/app/api/admin/whatsapp/proposals/[id]/route";
import { GET as settingsGet, PUT as settingsPut } from "../src/app/api/admin/whatsapp/settings/route";
import { bulkChats } from "../src/lib/whatsapp/panel/actions";

const database = new URL(process.env.DATABASE_URL ?? "postgres://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(database.hostname) || !/^\/mesapay_[a-z_]*(?:test|validation)$/.test(database.pathname))
  throw new Error("Isolated local test database required");

const SECRET = { msg: "SECRETO_MENSAJE_9911", name: "SECRETO_CONTACTO_8822", qr: "2@SECRETO_QR_7733", facts: "SECRETO_DATOS_6644", prop: "SECRETO_PROPUESTA_5555" };
const users: Record<string, string> = {};
const chats = new Set<string>();

beforeAll(async () => {
  vi.stubEnv("MESAPAY_SECRET_KEY", randomBytes(32).toString("hex"));
  users.owner = (await db.user.create({ data: { email: `wa-rev-owner-${randomUUID()}@example.test`, passwordHash: "x", role: "platform_admin" } })).id;
  for (const role of Object.values(Role)) {
    const key = role === "platform_admin" ? "admin2" : role;
    users[key] = (await db.user.create({ data: { email: `wa-rev-${key}-${randomUUID()}@example.test`, passwordHash: "x", role } })).id;
  }
});
beforeEach(async () => {
  // Datos de plataforma únicos: no tocar nada ajeno.
  expect(await db.waChat.count()).toBe(0);
  expect(await db.waConnection.count()).toBe(0);
  await db.waConnection.create({ data: { id: "platform", ownerUserId: users.owner } });
  as("owner");
});
afterEach(async () => {
  await db.waChat.deleteMany({ where: { id: { in: [...chats] } } });
  chats.clear();
  await db.waConnection.deleteMany({ where: { id: "platform" } });
  await db.waAgentSettings.deleteMany({ where: { id: "platform" } });
  await db.waAuthKey.deleteMany({ where: { type: "panel-test" } });
  await db.auditEvent.deleteMany({ where: { actorUserId: { in: Object.values(users) } } });
  // Sólo los cubos de límite del dueño de esta prueba (misma clave que rateLimit).
  const minute = Math.floor(Date.now() / 60_000);
  const keys = ["bulk", "send"].flatMap(b => [minute - 1, minute, minute + 1].map(m =>
    createHash("sha256").update(`wa-panel:${b}:${users.owner}:${m}`).digest("hex")));
  await db.rateLimitBucket.deleteMany({ where: { key: { in: keys } } });
  // Prospectos creados al encender el agente (ensureLeadForChat) o por la prueba: sólo los de mis usuarios.
  const mine = Object.values(users);
  await db.crmLead.deleteMany({ where: { OR: [{ assignedToUserId: { in: mine } }, { createdByUserId: { in: mine } }] } });
});
afterAll(async () => {
  await db.user.deleteMany({ where: { id: { in: Object.values(users) } } });
  vi.unstubAllEnvs();
  await db.$disconnect();
});

function as(who: string | null) {
  if (!who) { h.session = null; return; }
  const role: Role = who === "owner" || who === "admin2" ? "platform_admin" : who as Role;
  h.session = { user: { id: users[who], role, email: `${who}@example.test` } };
}
const ip = () => randomUUID();
function req(path: string, method = "GET", body?: unknown, raw?: string, realIp = ip()) {
  return new Request(`http://localhost/api/admin/whatsapp${path}`, {
    method, headers: { host: "localhost", "content-type": "application/json", "x-real-ip": realIp },
    ...(raw !== undefined ? { body: raw } : body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const params = <T,>(value: T) => ({ params: Promise.resolve(value) });
const number = () => "573" + randomInt(100_000_000, 1_000_000_000) + "@s.whatsapp.net";
async function chat(name = "Contacto") {
  const row = await resolveChat({ jid: number(), pushName: name });
  chats.add(row.id);
  return row;
}
const row = (id: string) => db.waChat.findUniqueOrThrow({ where: { id } });
const patch = (id: string, body: unknown) => chatPatch(req(`/chats/${id}`, "PATCH", body), params({ id }));

describe("acceso y no-store", () => {
  it("niega 403 con no-store a todo rol que no sea el dueño, con secretos reales sembrados", async () => {
    const c = await chat(SECRET.name);
    await recordMessage({ chatId: c.id, waMessageId: randomUUID(), fromMe: false, source: "live", sentAt: new Date(), text: SECRET.msg });
    const prop = await enqueue({ chatId: c.id, idempotencyKey: randomUUID(), author: "agent", text: SECRET.prop, status: "proposed" });
    await db.waConnection.update({ where: { id: "platform" }, data: { desiredState: "connected", lastHeartbeatAt: new Date() } });
    await writeConnection({ qr: { value: SECRET.qr, expiresAt: new Date(Date.now() + 60_000) } });
    await db.waAgentSettings.create({ data: { id: "platform", approvedFactsEnc: encrypt(SECRET.facts) } });

    // El dueño sí los ve: la prueba de no-fuga tiene sentido.
    const ownerView = [
      await (await chatsGet(req("/chats"))).text(),
      await (await messagesGet(req(`/chats/${c.id}/messages`), params({ id: c.id }))).text(),
      await (await proposalsGet(req("/proposals"))).text(),
      await (await settingsGet(req("/settings"))).text(),
    ].join("");
    for (const value of [SECRET.msg, SECRET.name, SECRET.prop, SECRET.facts]) expect(ownerView).toContain(value);
    expect((await (await connectionGet(req("/connection"))).json()).qrSvg).toContain("<svg");

    for (const who of [null, ...Object.values(Role).map(r => r === "platform_admin" ? "admin2" : r)]) {
      as(who);
      const responses = await Promise.all([
        connectionGet(req("/connection")),
        connectionPost(req("/connection", "POST", { action: "link" })),
        connectionPost(req("/connection", "POST", { action: "unlink", confirm: true })),
        chatsGet(req("/chats")),
        chatsPost(req("/chats", "POST", { ids: [c.id], action: "sales" })),
        chatGet(req(`/chats/${c.id}`), params({ id: c.id })),
        patch(c.id, { action: "mode", version: c.version, mode: "sales" }),
        messagesGet(req(`/chats/${c.id}/messages`), params({ id: c.id })),
        messagesPost(req(`/chats/${c.id}/messages`, "POST", { idempotencyKey: randomUUID(), text: "x" }), params({ id: c.id })),
        proposalsGet(req("/proposals")),
        proposalPost(req(`/proposals/${prop.id}`, "POST", { action: "approve" }), params({ id: prop.id })),
        settingsGet(req("/settings")),
        settingsPut(req("/settings", "PUT", { approvedFacts: "x" })),
      ]);
      for (const r of responses) {
        expect(r.status, String(who)).toBe(403);
        expect(r.headers.get("cache-control")).toContain("no-store");
        const text = await r.text();
        for (const value of Object.values(SECRET)) expect(text).not.toContain(value);
      }
    }
    expect((await row(c.id)).agentMode).toBe("off");
    expect((await db.waOutbox.findUniqueOrThrow({ where: { id: prop.id } })).status).toBe("proposed");
  });

  it("lleva no-store también en 400, 404, 409 y 429", async () => {
    const c = await chat();
    const responses = [
      await chatsGet(req("/chats?cursor=basura")),
      await chatGet(req("/chats/no-existe"), params({ id: "no-existe" })),
      await patch(c.id, { action: "mode", version: c.version + 7, mode: "sales" }),
    ];
    const fixedIp = ip();
    let limited: Response | undefined;
    for (let i = 0; i < 22 && !limited; i++) {
      const r = await chatsPost(req("/chats", "POST", { ids: [c.id], action: "off" }, undefined, fixedIp));
      if (r.status === 429) limited = r;
    }
    expect(limited).toBeDefined();
    responses.push(limited!);
    expect(responses.map(r => r.status)).toEqual([400, 404, 409, 429]);
    for (const r of responses) expect(r.headers.get("cache-control")).toContain("no-store");
  });
});

describe("bloqueante 1 · acción masiva atómica", () => {
  it("nunca enciende el agente en un chat que se excluye o pide no contactar a la vez", async () => {
    let wrong = 0;
    for (let i = 0; i < 20; i++) {
      const [ex, opt] = [await chat(`Ex${i}`), await chat(`Opt${i}`)];
      const [result] = await Promise.all([
        bulkChats([ex.id, opt.id], "sales"),
        excludeChat(ex.id),
        db.waChat.update({ where: { id: opt.id }, data: { agentState: "opted_out", optedOutAt: new Date(), agentMode: "off" } }),
      ]);
      const [rEx, rOpt] = [await row(ex.id), await row(opt.id)];
      if (rEx.storage === "excluded" && rEx.agentMode !== "off") wrong++;
      if (rOpt.agentState === "opted_out" && rOpt.agentMode !== "off") wrong++;
      // El recuento es el de la escritura: si la masiva llegó primero, la exclusión o
      // el opt-out posteriores apagan el modo; si llegó después, se los salta.
      expect(result.requested).toBe(2);
      expect(result.updated + result.skipped).toBe(2);
    }
    expect(wrong).toBe(0);
  });

  it("apagar cancela lo del agente en la misma transacción y cuenta únicos", async () => {
    const [a, b] = [await chat(), await chat()];
    for (const c of [a, b]) {
      await db.waChat.update({ where: { id: c.id }, data: { agentMode: "sales", agentState: "pending", replyDueAt: new Date() } });
      await enqueue({ chatId: c.id, idempotencyKey: randomUUID(), author: "agent", text: "p", status: "proposed" });
      await enqueue({ chatId: c.id, idempotencyKey: randomUUID(), author: "agent", text: "q" });
    }
    const result = await (await chatsPost(req("/chats", "POST", { ids: [a.id, b.id, a.id], action: "off" }))).json();
    expect(result).toEqual({ requested: 2, updated: 2, skipped: 0 });
    for (const c of [a, b]) {
      expect(await row(c.id)).toMatchObject({ agentMode: "off", agentState: "idle", replyDueAt: null });
      expect((await db.waOutbox.findMany({ where: { chatId: c.id } })).map(o => o.status)).toEqual(["cancelled", "cancelled"]);
    }
    const [event] = await db.auditEvent.findMany({ where: { kind: "whatsapp.chat.bulk", actorUserId: users.owner } });
    expect(event.diff).toEqual({ after: { action: "off", requested: 2, updated: 2, skipped: 0 } });
  });

  it("modo individual: apagar cancela lo del agente y conserva lo del dueño", async () => {
    const c = await chat();
    await db.waChat.update({ where: { id: c.id }, data: { agentMode: "sales", agentState: "pending" } });
    await enqueue({ chatId: c.id, idempotencyKey: randomUUID(), author: "agent", text: "a", status: "proposed" });
    const v = (await row(c.id)).version;
    expect((await patch(c.id, { action: "mode", version: v, mode: "off" })).status).toBe(200);
    expect(await row(c.id)).toMatchObject({ agentMode: "off", agentState: "idle" });
    expect((await db.waOutbox.findFirstOrThrow({ where: { chatId: c.id } })).status).toBe("cancelled");
  });
});

describe("bloqueante 2 · permitir contactar deja el agente apagado", () => {
  it("vuelve a idle con modo off y sin nada programado", async () => {
    const c = await chat();
    let v = (await row(c.id)).version;
    expect((await patch(c.id, { action: "mode", version: v, mode: "support" })).status).toBe(200);
    await db.waChat.update({ where: { id: c.id }, data: { agentState: "opted_out", optedOutAt: new Date(), nextFollowUpAt: new Date(Date.now() + 86_400_000) } });
    v = (await row(c.id)).version;
    expect((await patch(c.id, { action: "resume", version: v })).status).toBe(400);
    const res = await patch(c.id, { action: "allow_contact", version: v, confirm: true });
    expect((await res.json()).chat).toMatchObject({ mode: "off", state: "idle" });
    expect(await row(c.id)).toMatchObject({ agentMode: "off", optedOutAt: null, pendingSince: null, replyDueAt: null, nextFollowUpAt: null });
  });

  it("reanudar sale de la pausa por escribir y vale una sola vez por versión", async () => {
    const c = await chat();
    const v0 = (await row(c.id)).version;
    await patch(c.id, { action: "mode", version: v0, mode: "sales" });
    // Escribir desde el panel pausa al agente (lo hace enqueue del almacén).
    const sent = await messagesPost(req(`/chats/${c.id}/messages`, "POST", { idempotencyKey: randomUUID(), text: "hola" }), params({ id: c.id }));
    expect(sent.status).toBe(201);
    const detail = await (await chatGet(req(`/chats/${c.id}`), params({ id: c.id }))).json();
    expect(detail.chat).toMatchObject({ state: "paused_human", pauseCode: "owner_panel" });
    const v = (await row(c.id)).version;
    expect((await patch(c.id, { action: "resume", version: v })).status).toBe(200);
    expect((await patch(c.id, { action: "resume", version: v })).status).toBe(400);
    expect((await row(c.id)).agentState).toBe("idle");
  });
});

describe("bloqueante 3 · propuestas que no se pueden aprobar", () => {
  it("oculta y rechaza aprobar en chats no contactar, excluidos, con conflicto de identidad o sin texto", async () => {
    const [opt, ident, ok] = [await chat("Opt"), await chat("Ident"), await chat("Ok")];
    const p = async (chatId: string) => enqueue({ chatId, idempotencyKey: randomUUID(), author: "agent", text: "seguimiento", status: "proposed" });
    const [pOpt, pIdent, pOk] = [await p(opt.id), await p(ident.id), await p(ok.id)];
    const pNull = await db.waOutbox.create({ data: { chatId: ok.id, idempotencyKey: randomUUID(), waMessageId: randomBytes(10).toString("hex"), author: "agent", status: "proposed" } });
    await db.waChat.update({ where: { id: opt.id }, data: { agentState: "opted_out", optedOutAt: new Date() } });
    await db.waChat.update({ where: { id: ident.id }, data: { identityConflictAt: new Date() } });

    const list = await (await proposalsGet(req("/proposals"))).json();
    expect(list.proposals.map((x: { id: string }) => x.id)).toEqual([pOk.id]);
    expect(list.total).toBe(1);
    for (const id of [pOpt.id, pIdent.id, pNull.id]) {
      for (const body of [{ action: "approve" }, { action: "approve", text: "editado" }]) {
        expect((await proposalPost(req(`/proposals/${id}`, "POST", body), params({ id }))).status).toBe(404);
      }
      expect((await db.waOutbox.findUniqueOrThrow({ where: { id } })).status).toBe("proposed");
    }
    // Descartar sí se puede, para limpiar la bandeja.
    expect((await proposalPost(req(`/proposals/${pOpt.id}`, "POST", { action: "reject" }), params({ id: pOpt.id }))).status).toBe(200);
    expect((await (await chatsGet(req("/chats"))).json()).proposals).toBe(1);
  });

  it("aprueba sin editar una sola vez aunque lleguen dos aprobaciones a la vez", async () => {
    const c = await chat();
    const prop = await enqueue({ chatId: c.id, idempotencyKey: randomUUID(), author: "agent", text: "Hola", status: "proposed" });
    const statuses = (await Promise.all([1, 2].map(() =>
      proposalPost(req(`/proposals/${prop.id}`, "POST", { action: "approve" }), params({ id: prop.id }))))).map(r => r.status);
    expect(statuses.sort()).toEqual([200, 404]);
    expect((await db.waOutbox.findUniqueOrThrow({ where: { id: prop.id } })).status).toBe("queued");
  });
});

describe("bloqueante 4 · reintento por enqueue", () => {
  async function failed(chatId: string, text: string, status: "failed" | "uncertain" = "failed") {
    const out = await enqueue({ chatId, idempotencyKey: randomUUID(), author: "owner_panel", text });
    await db.waOutbox.update({ where: { id: out.id }, data: { status } });
    return out;
  }
  const retry = (chatId: string, retryOf: string, key: string) =>
    messagesPost(req(`/chats/${chatId}/messages`, "POST", { idempotencyKey: key, retryOf }), params({ id: chatId }));

  it("rechaza la clave de OTRO mensaje del mismo chat y no toca el original", async () => {
    const c = await chat();
    const k1 = randomUUID();
    expect((await messagesPost(req(`/chats/${c.id}/messages`, "POST", { idempotencyKey: k1, text: "Mensaje 1" }), params({ id: c.id }))).status).toBe(201);
    const out2 = await failed(c.id, "Mensaje 2");
    const res = await retry(c.id, out2.id, k1);
    expect(await res.json()).toEqual({ error: "key_conflict" });
    expect((await db.waOutbox.findUniqueOrThrow({ where: { id: out2.id } })).status).toBe("failed");
  });

  it("misma clave en dos chats a la vez: uno reintenta y el otro recibe key_conflict, nunca un 500", async () => {
    const [a, b] = [await chat(), await chat()];
    const [oa, ob] = [await failed(a.id, "A"), await failed(b.id, "B")];
    const key = randomUUID();
    const [ra, rb] = await Promise.all([retry(a.id, oa.id, key), retry(b.id, ob.id, key)]);
    const results = [[ra.status, await ra.json()], [rb.status, await rb.json()]];
    expect(results.map(([s]) => s).sort()).toEqual([201, 409]);
    expect(results.find(([s]) => s === 409)![1]).toEqual({ error: "key_conflict" });
    // El perdedor conserva su original para poder reintentar.
    const statuses = (await db.waOutbox.findMany({ where: { id: { in: [oa.id, ob.id] } } })).map(o => o.status).sort();
    expect(statuses).toEqual(["cancelled", "failed"]);
  });

  it("el reintento pasa por enqueue: id de WhatsApp del formato real, idempotente y pausa al agente", async () => {
    const c = await chat();
    const out = await failed(c.id, "precio aprobado", "uncertain");
    await db.waChat.update({ where: { id: c.id }, data: { agentMode: "sales", agentState: "idle" } });
    const key = randomUUID();
    const [x, y] = [await (await retry(c.id, out.id, key)).json(), await (await retry(c.id, out.id, key)).json()];
    expect(x.outbox.id).toBe(y.outbox.id);
    const fresh = await db.waOutbox.findUniqueOrThrow({ where: { id: x.outbox.id } });
    expect(fresh.waMessageId).toMatch(/^3EB0[0-9A-F]{18}$/);
    expect((await db.waOutbox.findUniqueOrThrow({ where: { id: out.id } })).status).toBe("cancelled");
    expect((await row(c.id)).agentState).toBe("paused_human");
  });
});

describe("bloqueante 6 · cursor manipulado", () => {
  it("responde 400 con no-store a fechas extremas, formatos raros e ids inválidos", async () => {
    await chat();
    const enc = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    for (const cursor of [
      enc(["-200000-01-01T00:00:00.000Z", "c1"]), enc(["+275760-01-01T00:00:00.000Z", "c1"]), enc(["99999-01-01T00:00:00.000Z", "c1"]),
      enc(["1990-01-01T00:00:00.000Z", "c1"]), enc(["2030-1-1", "c1"]), enc([null, "id con espacios"]), enc([null, "x".repeat(65)]), "%%%",
    ]) {
      const r = await chatsGet(req(`/chats?cursor=${encodeURIComponent(cursor)}`));
      expect(r.status, cursor).toBe(400);
      expect(r.headers.get("cache-control")).toContain("no-store");
    }
    expect((await chatsGet(req("/chats?mode=sales&mode=off"))).status).toBe(400);
    expect((await chatsGet(req("/chats?otra=1"))).status).toBe(400);
  });
});

describe("lista: búsqueda y filtros", () => {
  it("busca por nombre, número y prospecto, y aplica cada filtro", async () => {
    const ana = await chat("Ana Mejía");
    const beto = await chat("Beto");
    const lead = await db.crmLead.create({ data: { name: "Asadero El Fogón", countryCode: "CO", createdVia: "whatsapp", assignedToUserId: users.owner, createdByUserId: users.owner } });
    await db.waChat.update({ where: { id: beto.id }, data: { leadId: lead.id, agentMode: "support", agentState: "escalated" } });
    const carla = await chat("Carla");
    await db.waChat.update({ where: { id: carla.id }, data: { agentState: "paused_human", identityConflictAt: new Date() } });
    const ids = async (query: string) => ((await (await chatsGet(req(`/chats?${query}`))).json()).chats as { id: string }[]).map(c => c.id);

    expect(await ids("q=mejia")).toEqual([ana.id]);
    expect(await ids(`q=${encodeURIComponent(ana.phoneE164!.slice(-6))}`)).toEqual([ana.id]);
    expect(await ids("q=fogon")).toEqual([beto.id]);
    expect(await ids("mode=support")).toEqual([beto.id]);
    expect(await ids("status=escalated")).toEqual([beto.id]);
    expect(await ids("status=paused")).toEqual([carla.id]);
    expect(await ids("status=identity")).toEqual([carla.id]);
    expect(await ids("status=linked")).toEqual([beto.id]);
    expect((await ids("status=unlinked")).sort()).toEqual([ana.id, carla.id].sort());
    await db.waChat.update({ where: { id: ana.id }, data: { agentState: "opted_out", optedOutAt: new Date() } });
    expect(await ids("status=opted_out")).toEqual([ana.id]);
    await excludeChat(carla.id);
    expect(await ids("status=excluded")).toEqual([carla.id]);
    expect(await ids("")).not.toContain(carla.id);

    // Los grupos nunca aparecen ni se pueden tocar.
    const group = await resolveChat({ jid: "120363000000" + randomInt(100, 999) + "@g.us", pushName: "Grupo" });
    chats.add(group.id);
    expect(await ids("")).not.toContain(group.id);
    expect((await chatGet(req(`/chats/${group.id}`), params({ id: group.id }))).status).toBe(404);
    expect(await (await chatsPost(req("/chats", "POST", { ids: [group.id], action: "sales" }))).json()).toEqual({ requested: 1, updated: 0, skipped: 1 });
  });

  it("la búsqueda pagina por cursor sin repetir", async () => {
    for (let i = 0; i < 7; i++) await chat(`Lote ${i}`);
    const first = await (await chatsGet(req("/chats?q=lote&limit=3"))).json();
    expect(first.chats).toHaveLength(3);
    const second = await (await chatsGet(req(`/chats?q=lote&limit=3&cursor=${first.nextCursor}`))).json();
    const third = await (await chatsGet(req(`/chats?q=lote&limit=3&cursor=${second.nextCursor}`))).json();
    const all = [...first.chats, ...second.chats, ...third.chats].map((c: { id: string }) => c.id);
    expect(new Set(all).size).toBe(7);
    expect(third.nextCursor).toBeNull();
  });
});

describe("conexión y cuerpo", () => {
  it("desvincular sin servicio vivo borra la sesión en el acto; con baja pendiente no se puede vincular", async () => {
    await authKeys.setMany([{ type: "panel-test", keyId: randomUUID(), value: "secreto" }]);
    const res = await connectionPost(req("/connection", "POST", { action: "unlink", confirm: true }));
    expect((await res.json()).state).toBe("disconnected");
    expect(await db.waAuthKey.count({ where: { type: "panel-test" } })).toBe(0);
    const [event] = await db.auditEvent.findMany({ where: { kind: "whatsapp.unlink", actorUserId: users.owner } });
    expect(event.diff).toEqual({ after: { result: "disconnected" } });

    // Con el servicio vivo, sólo deja la orden: «desvinculando».
    await db.waConnection.update({ where: { id: "platform" }, data: {
      status: "open", desiredState: "connected", leaseOwner: "worker", leaseExpiresAt: new Date(Date.now() + 60_000), lastHeartbeatAt: new Date(),
    } });
    expect((await (await connectionPost(req("/connection", "POST", { action: "unlink", confirm: true }))).json()).state).toBe("disconnecting");
    expect(await (await connectionPost(req("/connection", "POST", { action: "link" }))).json()).toEqual({ error: "disconnect_pending" });
  });

  it("reintentar tras un estado terminal pide conectar de nuevo", async () => {
    await db.waConnection.update({ where: { id: "platform" }, data: { status: "error", desiredState: "connected", lastError: "connection_replaced", lastHeartbeatAt: new Date() } });
    const view = await (await connectionGet(req("/connection"))).json();
    expect(view).toMatchObject({ state: "error", errorCode: "connection_replaced" });
    await connectionPost(req("/connection", "POST", { action: "link" }));
    expect(await db.waConnection.findUniqueOrThrow({ where: { id: "platform" } })).toMatchObject({ status: "connecting", desiredState: "connected", lastError: null });
  });

  it("corta cuerpos de más de 64 KB antes de parsearlos y marca cada campo inválido de Ajustes", async () => {
    const big = JSON.stringify({ approvedFacts: "x".repeat(5_000_000) });
    const started = performance.now();
    expect((await settingsPut(req("/settings", "PUT", undefined, big))).status).toBe(400);
    expect(performance.now() - started).toBeLessThan(2000);
    const r = await settingsPut(req("/settings", "PUT", {
      agentName: null, effort: "turbo", maxRunsPerHour: 12, maxRepliesPerWindow: 0, loopWindowMinutes: 10,
      debounceSeconds: 20, maxDebounceSeconds: 90, pauseHoursAfterHuman: null,
      businessHours: { start: "07:00", end: "22:00", timeZone: "Marte/Olimpo" }, dailyBudgetRuns: 300, markReadOnReply: true, approvedFacts: "",
    }));
    const body = await r.json();
    expect(body.error).toBe("invalid");
    expect(body.fields.sort()).toEqual(["businessHours", "effort", "maxRepliesPerWindow"]);
  });
});
