import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { installPanelErrorReport } from "./whatsapp-panel-harness";
import type { Role } from "@prisma/client";
import { db } from "../src/lib/db";
import { encrypt } from "../src/lib/crypto";
import * as authKeys from "../src/lib/whatsapp/store/authKeys";
import { resolveChat } from "../src/lib/whatsapp/store/chats";
import { writeConnection } from "../src/lib/whatsapp/store/connection";
import { recordMessage } from "../src/lib/whatsapp/store/messages";
import { enqueue } from "../src/lib/whatsapp/store/outbox";
import { requestLink } from "../src/lib/whatsapp/panel/connection";
import { PanelError } from "../src/lib/whatsapp/panel/errors";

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

const database = new URL(process.env.DATABASE_URL ?? "postgres://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(database.hostname) || !/^\/mesapay_[a-z_]*(?:test|validation)$/.test(database.pathname))
  throw new Error("Isolated local test database required");

const PRIVATE = "texto privado del contacto";
const users: Record<"owner" | "admin2" | "comercial" | "operator", string> = { owner: "", admin2: "", comercial: "", operator: "" };
const chats = new Set<string>();

beforeAll(async () => {
  vi.stubEnv("MESAPAY_SECRET_KEY", randomBytes(32).toString("hex"));
  const roles: Record<keyof typeof users, Role> = { owner: "platform_admin", admin2: "platform_admin", comercial: "comercial", operator: "operator" };
  for (const [key, role] of Object.entries(roles) as [keyof typeof users, Role][]) {
    const user = await db.user.create({ data: { email: `wa-panel-${key}-${randomUUID()}@example.test`, passwordHash: "x", role } });
    users[key] = user.id;
  }
});
beforeEach(async () => {
  // La conexión y los chats son únicos para la plataforma: no tocar datos ajenos.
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
  await db.auditEvent.deleteMany({ where: { actorUserId: { in: Object.values(users) } } });
});
afterAll(async () => {
  // Encender el agente crea el prospecto del chat a nombre del dueño de la prueba.
  const mine = Object.values(users);
  await db.crmLead.deleteMany({ where: { OR: [{ assignedToUserId: { in: mine } }, { createdByUserId: { in: mine } }] } });
  await db.user.deleteMany({ where: { id: { in: Object.values(users) } } });
  vi.unstubAllEnvs();
  await db.$disconnect();
});

function as(who: keyof typeof users | null) {
  h.session = who ? { user: { id: users[who], role: who === "owner" || who === "admin2" ? "platform_admin" : who as Role, email: `${who}@example.test` } } : null;
}
const at = (ms: number) => new Date(Date.now() + ms);
const number = () => "573" + randomInt(100_000_000, 1_000_000_000) + "@s.whatsapp.net";
function req(path: string, method = "GET", body?: unknown) {
  return new Request(`http://localhost/api/admin/whatsapp${path}`, {
    method, headers: { host: "localhost", "content-type": "application/json", "x-real-ip": randomUUID() },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const params = <T,>(value: T) => ({ params: Promise.resolve(value) });
async function chat(name = "Contacto") {
  const row = await resolveChat({ jid: number(), pushName: name });
  chats.add(row.id);
  return row;
}
async function message(chatId: string, text = PRIVATE, ms = -1000) {
  return recordMessage({ chatId, waMessageId: randomUUID(), fromMe: false, source: "live", sentAt: at(ms), text });
}
const version = async (id: string) => (await db.waChat.findUniqueOrThrow({ where: { id } })).version;

describe("acceso", () => {
  it("responde 403 en todas las rutas a quien no es el dueño del buzón, sin cambiar nada", async () => {
    const c = await chat();
    const out = await enqueue({ chatId: c.id, idempotencyKey: randomUUID(), author: "agent", text: "propuesta", status: "proposed" });
    const calls = () => [
      connectionGet(req("/connection")),
      connectionPost(req("/connection", "POST", { action: "unlink", confirm: true })),
      chatsGet(req("/chats")),
      chatsPost(req("/chats", "POST", { ids: [c.id], action: "sales" })),
      chatGet(req(`/chats/${c.id}`), params({ id: c.id })),
      chatPatch(req(`/chats/${c.id}`, "PATCH", { action: "mode", version: 0, mode: "sales" }), params({ id: c.id })),
      messagesGet(req(`/chats/${c.id}/messages`), params({ id: c.id })),
      messagesPost(req(`/chats/${c.id}/messages`, "POST", { idempotencyKey: randomUUID(), text: "hola" }), params({ id: c.id })),
      proposalsGet(req("/proposals")),
      proposalPost(req(`/proposals/${out.id}`, "POST", { action: "approve" }), params({ id: out.id })),
      settingsGet(req("/settings")),
      settingsPut(req("/settings", "PUT", {}), undefined as never),
    ];
    for (const who of ["admin2", "comercial", "operator", null] as const) {
      as(who);
      const responses = await Promise.all(calls());
      expect(responses.map(r => r.status), String(who)).toEqual(responses.map(() => 403));
      for (const r of responses) expect(await r.text()).not.toContain(PRIVATE);
    }
    const after = await db.waChat.findUniqueOrThrow({ where: { id: c.id } });
    expect(after).toMatchObject({ agentMode: "off", version: c.version });
    expect((await db.waOutbox.findUniqueOrThrow({ where: { id: out.id } })).status).toBe("proposed");
    expect(await db.waOutbox.count({ where: { chatId: c.id } })).toBe(1);
    expect((await db.waConnection.findUniqueOrThrow({ where: { id: "platform" } })).ownerUserId).toBe(users.owner);
  });

  it("sin dueño, el primer platform_admin que vincula queda como dueño y el otro pierde el acceso", async () => {
    await db.waConnection.update({ where: { id: "platform" }, data: { ownerUserId: null } });
    const results = await Promise.allSettled([requestLink(users.owner), requestLink(users.admin2)]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find(r => r.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(PanelError);
    const { ownerUserId, desiredState } = await db.waConnection.findUniqueOrThrow({ where: { id: "platform" } });
    expect(desiredState).toBe("connected");
    const loser = ownerUserId === users.owner ? "admin2" : "owner";
    as(loser);
    expect((await connectionGet(req("/connection"))).status).toBe(403);
  });
});

describe("conexión", () => {
  it("entrega el QR sólo como SVG, sin caché, y desvincular exige confirmación y borra la sesión", async () => {
    const qr = "2@private-pairing-" + randomUUID();
    await db.waConnection.update({ where: { id: "platform" }, data: { desiredState: "connected", lastHeartbeatAt: new Date() } });
    await writeConnection({ qr: { value: qr, expiresAt: at(30_000) } });
    const response = await connectionGet(req("/connection"));
    expect(response.headers.get("cache-control")).toContain("no-store");
    const body = await response.json();
    expect(body.state).toBe("pairing");
    expect(body.qrSvg).toContain("<svg");
    expect(JSON.stringify(body)).not.toContain(qr);

    await authKeys.setMany([{ type: "creds", keyId: "x-" + randomUUID(), value: "secreto" }]);
    expect((await connectionPost(req("/connection", "POST", { action: "unlink" }))).status).toBe(400);
    expect(await db.waAuthKey.count()).toBeGreaterThan(0);
    const unlinked = await connectionPost(req("/connection", "POST", { action: "unlink", confirm: true }));
    // Sin servicio vivo el almacén borra la sesión en el acto (requestDisconnect).
    expect((await unlinked.json()).state).toBe("disconnected");
    expect(await db.waAuthKey.count()).toBe(0);
    const audit = await db.auditEvent.findMany({ where: { actorUserId: users.owner } });
    expect(audit.map(a => a.kind)).toEqual(["whatsapp.unlink"]);
  });

  it("da el servicio por detenido si se pidió conectar y el latido tiene más de 60 s", async () => {
    await db.waConnection.update({ where: { id: "platform" }, data: { desiredState: "connected", status: "open", lastHeartbeatAt: at(-61_000) } });
    expect((await (await connectionGet(req("/connection"))).json()).state).toBe("service_down");
  });
});

describe("envío del dueño", () => {
  it("es idempotente ante doble clic y rechaza la misma clave con otro texto u otro chat", async () => {
    const [a, b] = [await chat(), await chat()];
    const key = randomUUID();
    const send = (chatId: string, text = "Hola, ¿cómo vas?") =>
      messagesPost(req(`/chats/${chatId}/messages`, "POST", { idempotencyKey: key, text }), params({ id: chatId }));
    const [first, second] = await Promise.all([send(a.id), send(a.id)]);
    expect([first.status, second.status]).toEqual([201, 201]);
    expect((await first.json()).outbox.id).toBe((await second.json()).outbox.id);
    expect(await db.waOutbox.count({ where: { chatId: a.id } })).toBe(1);
    expect(await (await send(a.id, "otro texto")).json()).toEqual({ error: "key_conflict" });
    expect((await send(b.id)).status).toBe(409);
    expect(await db.waOutbox.count({ where: { idempotencyKey: key } })).toBe(1);
  });

  it("reintenta un envío incierto sólo a pedido, una vez por clave", async () => {
    const c = await chat();
    const original = await enqueue({ chatId: c.id, idempotencyKey: randomUUID(), author: "owner_panel", text: "precio aprobado" });
    await db.waOutbox.update({ where: { id: original.id }, data: { status: "uncertain" } });
    const key = randomUUID();
    const retry = () => messagesPost(req(`/chats/${c.id}/messages`, "POST", { idempotencyKey: key, retryOf: original.id }), params({ id: c.id }));
    const [x, y] = [await (await retry()).json(), await (await retry()).json()];
    expect(x.outbox.id).toBe(y.outbox.id);
    const rows = await db.waOutbox.findMany({ where: { chatId: c.id }, orderBy: { createdAt: "asc" } });
    expect(rows.map(r => r.status)).toEqual(["cancelled", "queued"]);
    expect(rows[1].waMessageId).not.toBe(rows[0].waMessageId);
    const again = await messagesPost(req(`/chats/${c.id}/messages`, "POST", { idempotencyKey: randomUUID(), retryOf: original.id }), params({ id: c.id }));
    expect(await again.json()).toEqual({ error: "not_retryable" });
  });
});

describe("acciones sobre chats", () => {
  it("la acción masiva cambia el modo, incrementa la versión y audita sólo el recuento", async () => {
    const active = [await chat("Ana"), await chat("Beto"), await chat("Carla")];
    for (const c of active) await message(c.id);
    const optedOut = await chat("No contactar");
    await db.waChat.update({ where: { id: optedOut.id }, data: { agentState: "opted_out", optedOutAt: new Date() } });
    const excluded = await chat("Excluido");
    await db.waChat.update({ where: { id: excluded.id }, data: { storage: "excluded" } });
    const ids = [...active, optedOut, excluded].map(c => c.id);
    const before = Object.fromEntries(await Promise.all(ids.map(async id => [id, await version(id)])));

    const response = await chatsPost(req("/chats", "POST", { ids: [...ids, ids[0], "no-existe"], action: "sales" }));
    // 6 ids únicos (uno se repite y otro no existe): 3 cambian y 3 se omiten.
    expect(await response.json()).toEqual({ requested: 6, updated: 3, skipped: 3 });
    for (const c of active) {
      const row = await db.waChat.findUniqueOrThrow({ where: { id: c.id } });
      expect(row.agentMode).toBe("sales");
      expect(row.version).toBe(before[c.id] + 1);
    }
    for (const id of [optedOut.id, excluded.id]) expect(await version(id)).toBe(before[id]);

    const [event] = await db.auditEvent.findMany({ where: { actorUserId: users.owner, kind: "whatsapp.chat.bulk" } });
    expect(event.diff).toEqual({ after: { action: "sales", requested: 6, updated: 3, skipped: 3 } });
    const serialized = JSON.stringify(event);
    for (const value of [PRIVATE, "Ana", ...ids]) expect(serialized).not.toContain(value);
  });

  it("detecta la versión vieja y separa reanudar de «permitir contactar»", async () => {
    const c = await chat();
    const v = await version(c.id);
    const patch = (body: unknown) => chatPatch(req(`/chats/${c.id}`, "PATCH", body), params({ id: c.id }));
    expect((await patch({ action: "mode", version: v, mode: "support" })).status).toBe(200);
    expect(await (await patch({ action: "mode", version: v, mode: "sales" })).json()).toEqual({ error: "version_conflict" });

    await db.waChat.update({ where: { id: c.id }, data: { agentState: "opted_out", optedOutAt: new Date() } });
    const v2 = await version(c.id);
    expect((await patch({ action: "resume", version: v2 })).status).toBe(400);
    expect((await patch({ action: "mode", version: v2, mode: "sales" })).status).toBe(409);
    expect((await patch({ action: "allow_contact", version: v2 })).status).toBe(400);
    expect((await patch({ action: "allow_contact", version: v2, confirm: true })).status).toBe(200);
    expect(await db.waChat.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({ agentState: "idle", optedOutAt: null });
  });

  it("excluir exige confirmación, borra el contenido guardado y se puede volver a incluir", async () => {
    const c = await chat();
    await message(c.id);
    await enqueue({ chatId: c.id, idempotencyKey: randomUUID(), author: "owner_panel", text: PRIVATE });
    const patch = (body: unknown) => chatPatch(req(`/chats/${c.id}`, "PATCH", body), params({ id: c.id }));
    expect((await patch({ action: "exclude" })).status).toBe(400);
    expect(await db.waMessage.count({ where: { chatId: c.id } })).toBe(1);

    const excluded = await patch({ action: "exclude", confirm: true });
    expect((await excluded.json()).chat).toMatchObject({ storage: "excluded", preview: null });
    expect(await db.waMessage.count({ where: { chatId: c.id } })).toBe(0);
    expect(await db.waOutbox.count({ where: { chatId: c.id, textEnc: { not: null } } })).toBe(0);
    const row = await db.waChat.findUniqueOrThrow({ where: { id: c.id } });
    expect(row.lastMessagePreviewEnc).toBeNull();
    const thread = await (await messagesGet(req(`/chats/${c.id}/messages`), params({ id: c.id }))).json();
    expect(thread.messages).toEqual([]);

    expect((await patch({ action: "include" })).status).toBe(200);
    expect((await db.waChat.findUniqueOrThrow({ where: { id: c.id } })).storage).toBe("full");
  });
});

describe("propuestas del agente", () => {
  it("aprueba editando o descarta, y cada propuesta se resuelve una sola vez", async () => {
    const c = await chat();
    const [p1, p2] = await Promise.all([1, 2].map(() =>
      enqueue({ chatId: c.id, idempotencyKey: randomUUID(), author: "agent", text: "¿Cómo les ha ido?", status: "proposed" })));
    const list = await (await proposalsGet(req("/proposals"))).json();
    expect(list.proposals.map((p: { id: string }) => p.id).sort()).toEqual([p1.id, p2.id].sort());

    const approve = await proposalPost(req(`/proposals/${p1.id}`, "POST", { action: "approve", text: "Texto editado por el dueño" }), params({ id: p1.id }));
    expect(approve.status).toBe(200);
    expect((await proposalPost(req(`/proposals/${p1.id}`, "POST", { action: "reject" }), params({ id: p1.id }))).status).toBe(404);
    expect((await proposalPost(req(`/proposals/${p2.id}`, "POST", { action: "reject" }), params({ id: p2.id }))).status).toBe(200);
    expect((await db.waOutbox.findUniqueOrThrow({ where: { id: p1.id } })).status).toBe("queued");
    expect((await db.waOutbox.findUniqueOrThrow({ where: { id: p2.id } })).status).toBe("cancelled");
    const pending = await (await messagesGet(req(`/chats/${c.id}/messages`), params({ id: c.id }))).json();
    expect(pending.pending).toEqual([expect.objectContaining({ id: p1.id, text: "Texto editado por el dueño", status: "queued" })]);
    const events = await db.auditEvent.findMany({ where: { actorUserId: users.owner, kind: { startsWith: "whatsapp.proposal" } } });
    expect(events).toHaveLength(2);
    expect(JSON.stringify(events)).not.toContain("Texto editado");
  });
});

describe("ajustes", () => {
  const base = {
    agentName: "Laura", effort: "high", maxRunsPerHour: 6, maxRepliesPerWindow: 4, loopWindowMinutes: 15,
    debounceSeconds: 25, maxDebounceSeconds: 90, pauseHoursAfterHuman: 12,
    businessHours: { start: "08:00", end: "18:00", timeZone: "America/Bogota" },
    dailyBudgetRuns: 100, markReadOnReply: false, approvedFacts: "Horario: lunes a viernes",
  };
  it("guarda el contrato de T5, versiona los datos aprobados y audita sólo los nombres", async () => {
    // El interruptor del agente no se toca desde Ajustes: tiene su propia ruta.
    expect((await settingsPut(req("/settings", "PUT", { ...base, agentEnabled: true }), undefined as never)).status).toBe(400);
    expect((await db.waConnection.findUniqueOrThrow({ where: { id: "platform" } })).agentEnabled).toBe(false);

    const saved = await (await settingsPut(req("/settings", "PUT", base), undefined as never)).json();
    expect(saved).toMatchObject({ ...base, approvedFactsVersion: 1, agentAvailable: true, agentEnabled: false });
    const row = await db.waAgentSettings.findUniqueOrThrow({ where: { id: "platform" } });
    expect(row).toMatchObject({ agentName: "Laura", effort: "high", maxRunsPerHour: 6, markReadOnReply: false });
    const [event] = await db.auditEvent.findMany({ where: { actorUserId: users.owner, kind: "whatsapp.settings.update" } });
    expect(JSON.stringify(event)).not.toContain("lunes a viernes");
    expect((event.diff as { after: { fields: string[] } }).after.fields).toEqual(expect.arrayContaining(["approvedFacts", "effort", "agentName"]));

    // El horario es obligatorio; admite rangos nocturnos. Sin cambiar los datos aprobados, su versión no sube.
    expect((await settingsPut(req("/settings", "PUT", { ...base, businessHours: null }), undefined as never)).status).toBe(400);
    const moved = await (await settingsPut(req("/settings", "PUT", { ...base, businessHours: { start: "22:00", end: "06:00", timeZone: "America/Mexico_City" } }), undefined as never)).json();
    expect(moved.businessHours).toEqual({ start: "22:00", end: "06:00", timeZone: "America/Mexico_City" });
    expect(moved.approvedFactsVersion).toBe(1);
    // Vaciar el nombre lo guarda como nulo.
    expect((await (await settingsPut(req("/settings", "PUT", { ...base, agentName: "  " }), undefined as never)).json()).agentName).toBeNull();
  });
});

describe("lista de chats", () => {
  it("pagina miles de chats por cursor sin repetir ni saltar, aunque lleguen chats nuevos", { timeout: 60_000 }, async () => {
    const base = Date.now() - 86_400_000;
    const rows = Array.from({ length: 5000 }, (_, i) => ({
      id: `wa-panel-${randomUUID()}`,
      jid: number(),
      kind: "individual" as const,
      pushNameEnc: encrypt(`Importado ${i}`),
      // Empates de fecha y chats sin mensajes: el cursor debe desempatar por id.
      lastMessageAt: i % 10 === 0 ? null : new Date(base + Math.floor(i / 3) * 1000),
    }));
    await db.waChat.createMany({ data: rows, skipDuplicates: true });
    rows.forEach(r => chats.add(r.id));
    const created = await db.waChat.count({ where: { id: { in: rows.map(r => r.id) } } });

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
      const page: { chats: { id: string; lastMessageAt: string | null }[]; nextCursor: string | null } =
        await (await chatsGet(req(`/chats${query}`))).json();
      seen.push(...page.chats.map(c => c.id));
      cursor = page.nextCursor;
      if (pages++ === 3) {
        // Un chat nuevo con mensaje reciente aparece arriba, no en medio.
        const fresh = await chat("Nuevo");
        await message(fresh.id, "hola", 0);
      }
    } while (cursor && pages < 200);
    expect(seen.length).toBe(created);
    expect(new Set(seen).size).toBe(seen.length);
    const nulls = seen.map(id => rows.find(r => r.id === id)!.lastMessageAt === null);
    expect(nulls.indexOf(true)).toBe(nulls.length - nulls.filter(Boolean).length);

    // Los nombres van cifrados: la búsqueda los descifra en el servidor.
    const started = performance.now();
    const filtered = await (await chatsGet(req("/chats?q=importado%201234&mode=off"))).json();
    const elapsed = performance.now() - started;
    console.info("wa-panel name search over 5000 chats (ms):", Math.round(elapsed));
    expect(filtered.chats.length).toBeGreaterThan(0);
    for (const c of filtered.chats) expect(c.name).toContain("Importado 1234");
    expect(elapsed).toBeLessThan(2000);
    expect((await chatsGet(req("/chats?cursor=basura"))).status).toBe(400);
  });
});
