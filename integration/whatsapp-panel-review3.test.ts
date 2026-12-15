// Tercera revisión del panel: errores de reintento tragados, borrado del CRM
// frente a un chat aún sin enlazar, pausa vencida, chat desaparecido y
// aprobación bajo el bloqueo del chat.
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Role } from "@prisma/client";
import { installPanelErrorReport, panelErrors } from "./whatsapp-panel-harness";
import { db } from "../src/lib/db";
import { phoneVariants } from "../src/lib/whatsapp/phones";
import { resolveChat } from "../src/lib/whatsapp/store/chats";
import { enqueue } from "../src/lib/whatsapp/store/outbox";

const h = vi.hoisted(() => ({ session: null as null | { user: { id: string; role: Role; email: string } } }));
vi.mock("@/auth", () => ({ auth: async () => h.session }));
vi.mock("@/lib/secureApi", async importOriginal =>
  (await import("./whatsapp-panel-harness")).withCapture(await importOriginal()));
installPanelErrorReport();

import { DELETE as deleteContact } from "../src/app/api/crm/contacts/[id]/route";
import { DELETE as deleteLead } from "../src/app/api/crm/leads/[id]/route";
import { GET as chatsGet } from "../src/app/api/admin/whatsapp/chats/route";
import { GET as chatGet, PATCH as chatPatch } from "../src/app/api/admin/whatsapp/chats/[id]/route";
import { POST as messagesPost } from "../src/app/api/admin/whatsapp/chats/[id]/messages/route";
import { POST as proposalPost } from "../src/app/api/admin/whatsapp/proposals/[id]/route";

const database = new URL(process.env.DATABASE_URL ?? "postgres://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(database.hostname) || !/^\/mesapay_[a-z_]*(?:test|validation)$/.test(database.pathname))
  throw new Error("Isolated local test database required");

let owner = "";
const chats = new Set<string>();

beforeAll(async () => {
  vi.stubEnv("MESAPAY_SECRET_KEY", randomBytes(32).toString("hex"));
  owner = (await db.user.create({ data: { email: `wa-r3-${randomUUID()}@example.test`, passwordHash: "x", role: "platform_admin" } })).id;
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
const crmReq = (path: string) => new Request(`http://localhost/api/crm${path}`, { method: "DELETE", headers: { host: "localhost", "x-real-ip": randomUUID() } });
const params = <T,>(value: T) => ({ params: Promise.resolve(value) });
async function chat(name = "Contacto") {
  const row = await resolveChat({ jid: "573" + randomInt(100_000_000, 1_000_000_000) + "@s.whatsapp.net", pushName: name });
  chats.add(row.id);
  return row;
}
const gate = () => { let open!: () => void; const p = new Promise<void>(r => (open = r)); return { p, open }; };

describe("1 · un abrazo mortal dentro de la transacción no se convierte en 404", () => {
  it("cambiar el modo: otra transacción toma el chat y luego el aviso del teléfono", async () => {
    const c = await chat();
    const key = phoneVariants(c.phoneE164!).sort()[0];
    const locked = gate();
    // B: chat → aviso. El panel: aviso → chat (orden canónico). El panel espera primero y es la víctima.
    const other = db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "WaChat" WHERE id = ${c.id} FOR UPDATE`;
      locked.open();
      await new Promise(resolve => setTimeout(resolve, 250));
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}), 874)`;
    }, { timeout: 15_000 }).catch(error => error);
    await locked.p;
    const res = await chatPatch(req(`/chats/${c.id}`, "PATCH", { action: "mode", version: c.version, mode: "sales" }), params({ id: c.id }));
    await other;
    expect(panelErrors()).toEqual([]);
    expect(res.status).toBe(200);
    expect((await db.waChat.findUniqueOrThrow({ where: { id: c.id } })).agentMode).toBe("sales");
  }, 15_000);

  it("reintentar un envío: otra transacción toma el envío original y luego el chat", async () => {
    const c = await chat();
    const original = await enqueue({ chatId: c.id, idempotencyKey: randomUUID(), author: "owner_panel", text: "hola" });
    await db.waOutbox.update({ where: { id: original.id }, data: { status: "failed" } });
    const locked = gate();
    const started = gate();
    const other = db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "WaOutbox" WHERE id = ${original.id} FOR UPDATE`;
      locked.open();
      await started.p;
      await new Promise(resolve => setTimeout(resolve, 250));
      await tx.$queryRaw`SELECT id FROM "WaChat" WHERE id = ${c.id} FOR UPDATE`;
    }, { timeout: 15_000 }).catch(error => error);
    await locked.p;
    const retry = messagesPost(req(`/chats/${c.id}/messages`, "POST", { idempotencyKey: randomUUID(), retryOf: original.id }), params({ id: c.id }));
    started.open();
    const [res] = await Promise.all([retry, other]);
    expect(panelErrors()).toEqual([]);
    expect(res.status).toBe(201);
  }, 15_000);
});

const ROUNDS = Number(process.env.WA_CRM_RACE_ROUNDS ?? 40);

describe("2 · borrar del CRM frente a un chat aún sin enlazar con el mismo teléfono", () => {
  for (const target of ["lead", "contact"] as const) {
    it(`borrar el ${target} y encender el agente a la vez: nunca un 500 ni un enlace al borrado (40 rondas)`, async () => {
      const failures: string[] = [];
      for (let round = 0; round < ROUNDS; round++) {
        const phone = "+573" + randomInt(100_000_000, 999_999_999);
        const c = await resolveChat({ jid: `${phone.slice(1)}@s.whatsapp.net`, pushName: `Sin enlazar ${round}` });
        chats.add(c.id);
        const lead = await db.crmLead.create({ data: {
          name: `Lead ${round}`, countryCode: "CO", stage: "nuevo", createdVia: "manual", assignedToUserId: owner, createdByUserId: owner,
          contacts: { create: { name: `Contacto ${round}`, phone, isPrimary: true } },
        }, include: { contacts: true } });
        const contactId = lead.contacts[0].id;
        const [del, mode] = await Promise.all([
          target === "lead"
            ? deleteLead(crmReq(`/leads/${lead.id}`), params({ id: lead.id }))
            : deleteContact(crmReq(`/contacts/${contactId}`), params({ id: contactId })),
          chatPatch(req(`/chats/${c.id}`, "PATCH", { action: "mode", version: c.version, mode: "sales" }), params({ id: c.id })),
        ]);
        if (del.status !== 200 || mode.status !== 200) failures.push(`${round}: borrar ${del.status}, modo ${mode.status}`);
        const row = await db.waChat.findUniqueOrThrow({ where: { id: c.id } });
        if (target === "lead" && row.leadId === lead.id) failures.push(`${round}: enlazado al lead borrado`);
        if (row.contactId === contactId) failures.push(`${round}: enlazado al contacto borrado`);
      }
      expect(panelErrors()).toEqual([]);
      expect(failures).toEqual([]);
    }, 60_000);
  }
});

describe("3 · pausa con plazo vencida sin paso del worker", () => {
  it("ni etiqueta ni aviso de pausa ni filtro «en pausa»; una pausa vigente sí", async () => {
    await db.waAgentSettings.create({ data: { id: "platform", pauseHoursAfterHuman: 1, businessHours: { start: "00:00", end: "00:00", timeZone: "UTC" } } });
    const [expired, active, manual] = [await chat("Vencida"), await chat("Vigente"), await chat("Manual")];
    const pause = (id: string, hoursAgo: number, reason: "owner_panel" | "manual" = "owner_panel") =>
      db.waChat.update({ where: { id }, data: { agentMode: "sales", agentState: "paused_human", pausedReason: reason, pausedAt: new Date(Date.now() - hoursAgo * 3_600_000) } });
    await pause(expired.id, 3);
    await pause(active.id, 0.25);
    await pause(manual.id, 30, "manual");

    const detail = await (await chatGet(req(`/chats/${expired.id}`), params({ id: expired.id }))).json();
    expect(detail.chat.badges).not.toContain("paused");
    expect(detail.chat.pauseCode).toBeNull();
    expect(detail.agent.status.kind).toBe("ready");
    const activeDetail = await (await chatGet(req(`/chats/${active.id}`), params({ id: active.id }))).json();
    expect(activeDetail.chat.badges).toContain("paused");
    expect(activeDetail.agent.status.kind).toBe("paused");

    const list = await (await chatsGet(req("/chats?status=paused"))).json();
    const ids = list.chats.map((x: { id: string }) => x.id).sort();
    expect(ids).toEqual([active.id, manual.id].sort());
  });
});

describe("4 · chat desaparecido entre la lectura y la escritura", () => {
  it("excluir, incluir y ver el chat de un id que ya no existe: 404, nunca 500", async () => {
    const c = await chat();
    await db.waChat.delete({ where: { id: c.id } });
    chats.delete(c.id);
    for (const body of [{ action: "exclude", confirm: true }, { action: "include" }]) {
      expect((await chatPatch(req(`/chats/${c.id}`, "PATCH", body), params({ id: c.id }))).status).toBe(404);
    }
    expect((await chatGet(req(`/chats/${c.id}`), params({ id: c.id }))).status).toBe(404);
    expect(panelErrors()).toEqual([]);
  });
});

describe("5 · aprobar bajo el bloqueo del chat padre", () => {
  it("un «no contactar» que se confirma mientras la aprobación espera el bloqueo la impide", async () => {
    const c = await chat();
    await db.waChat.update({ where: { id: c.id }, data: { agentMode: "sales" } });
    const prop = await enqueue({ chatId: c.id, idempotencyKey: randomUUID(), author: "agent", text: "seguimiento", status: "proposed" });
    const locked = gate();
    const started = gate();
    const other = db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "WaChat" WHERE id = ${c.id} FOR UPDATE`;
      locked.open();
      await started.p;
      await new Promise(resolve => setTimeout(resolve, 200));
      await tx.waChat.update({ where: { id: c.id }, data: { agentState: "opted_out", optedOutAt: new Date() } });
    }, { timeout: 15_000 });
    await locked.p;
    const approve = proposalPost(req(`/proposals/${prop.id}`, "POST", { action: "approve" }), params({ id: prop.id }));
    started.open();
    const [res] = await Promise.all([approve, other]);
    expect(res.status).toBe(404);
    expect((await db.waOutbox.findUniqueOrThrow({ where: { id: prop.id } })).status).toBe("proposed");
  }, 15_000);
});
