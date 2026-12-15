// Borrar un lead o un contacto del CRM mientras WhatsApp registra actividad
// en sus chats. WhatsApp bloquea WaChat → CRM; el borrado pone en NULL
// WaChat.leadId/contactId (ON DELETE SET NULL). Si el borrado no bloquea
// antes los chats por id, el orden se invierte y PostgreSQL aborta (40P01).
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Role } from "@prisma/client";
import { db } from "../src/lib/db";
import { ensureLeadForChat } from "../src/lib/whatsapp/crm";
import { resolveChat } from "../src/lib/whatsapp/store/chats";
import { recordMessage } from "../src/lib/whatsapp/store/messages";

const h = vi.hoisted(() => ({ session: null as null | { user: { id: string; role: Role; email: string } }, aborts: [] as string[] }));
vi.mock("@/auth", () => ({ auth: async () => h.session }));
// El reintento del almacén con un contador de abortos 40P01/40001 de
// PostgreSQL, antes de reintentar: el orden de bloqueos debe bastar.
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
    ...actual,
    withConflictRetry,
    storeTransaction: ((operation, options) => withConflictRetry(() => client.$transaction(operation, options))) as typeof actual.storeTransaction,
  };
});

import { DELETE as deleteContact } from "../src/app/api/crm/contacts/[id]/route";
import { DELETE as deleteLead } from "../src/app/api/crm/leads/[id]/route";

const database = new URL(process.env.DATABASE_URL ?? "postgres://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(database.hostname) || !/^\/mesapay_[a-z_]*(?:test|validation)$/.test(database.pathname))
  throw new Error("Isolated local test database required");

let owner = "";
const chats: string[] = [];

beforeAll(async () => {
  vi.stubEnv("MESAPAY_SECRET_KEY", randomBytes(32).toString("hex"));
  owner = (await db.user.create({ data: { email: `crm-wa-${randomUUID()}@example.test`, passwordHash: "x", role: "platform_admin" } })).id;
  h.session = { user: { id: owner, role: "platform_admin", email: "owner@example.test" } };
  expect(await db.waConnection.count()).toBe(0);
  await db.waConnection.create({ data: { id: "platform", ownerUserId: owner } });
});
afterAll(async () => {
  await db.waChat.deleteMany({ where: { id: { in: chats } } });
  await db.waConnection.deleteMany({ where: { id: "platform" } });
  await db.auditEvent.deleteMany({ where: { actorUserId: owner } });
  await db.crmLead.deleteMany({ where: { OR: [{ assignedToUserId: owner }, { createdByUserId: owner }] } });
  await db.user.deleteMany({ where: { id: owner } });
  vi.unstubAllEnvs();
  await db.$disconnect();
});

const req = (path: string) => new Request(`http://localhost${path}`, {
  method: "DELETE", headers: { host: "localhost", "x-real-ip": randomUUID() },
});
const params = (id: string) => ({ params: Promise.resolve({ id }) });

describe("borrar lead o contacto del CRM con actividad de WhatsApp en sus chats", () => {
  it("25 rondas × 12 chats: ningún borrado aborta y los chats dejan de apuntar a lo borrado, con sus mensajes", async () => {
    const failures: string[] = [];
    h.aborts.length = 0;
    for (let round = 0; round < 25; round++) {
      const round_chats = [];
      for (let k = 0; k < 12; k++) {
        const c = await resolveChat({ jid: "573" + randomInt(100_000_000, 1_000_000_000) + "@s.whatsapp.net", pushName: "Contacto" });
        chats.push(c.id);
        await db.waChat.update({ where: { id: c.id }, data: { agentMode: "sales" } });
        const link = await ensureLeadForChat(c.id);
        expect(link).not.toBeNull();
        // Actividad previa: así el borrado del lead arrastra también sus filas de CRM.
        await recordMessage({ chatId: c.id, waMessageId: randomUUID(), fromMe: false, source: "live", sentAt: new Date(), text: "hola" });
        round_chats.push({ id: c.id, ...link! });
      }
      const leadsGone = round_chats.slice(0, 3);
      const contactsGone = round_chats.slice(3, 6);
      const results = await Promise.all([
        ...leadsGone.map(c => deleteLead(req(`/api/crm/leads/${c.leadId}`), params(c.leadId)).then(r => ["lead", r.status] as const)),
        ...contactsGone.map(c => deleteContact(req(`/api/crm/contacts/${c.contactId}`), params(c.contactId)).then(r => ["contact", r.status] as const)),
        // WhatsApp: un mensaje en vivo por chat (bloquea el chat y escribe la actividad del lead).
        ...round_chats.map(c => recordMessage({ chatId: c.id, waMessageId: randomUUID(), fromMe: round % 2 === 0, source: "live", sentAt: new Date(), text: "x" })
          .then(() => ["whatsapp", 200] as const, () => ["whatsapp", 500] as const)),
      ]);
      for (const [kind, status] of results) if (status !== 200) failures.push(`${kind}:${status}`);
      for (const [n, c] of [...leadsGone, ...contactsGone].entries()) {
        if (results[n][1] !== 200) continue;
        // El borrado deja el chat sin ese lead/contacto (SET NULL). Si el mensaje
        // simultáneo llega después, WhatsApp crea uno nuevo: nunca el borrado.
        const row = await db.waChat.findUniqueOrThrow({ where: { id: c.id } });
        if (n < 3) expect(row.leadId).not.toBe(c.leadId);
        expect(row.contactId).not.toBe(c.contactId);
        expect(await db.waMessage.count({ where: { chatId: c.id } })).toBe(2);
      }
    }
    const tally = failures.reduce<Record<string, number>>((acc, f) => ({ ...acc, [f]: (acc[f] ?? 0) + 1 }), {});
    expect(tally, "borrados o mensajes que fallaron (de 75 leads, 75 contactos y 300 mensajes)").toEqual({});
    // Ni un aborto de PostgreSQL, tampoco de los que el reintento ocultaría.
    expect(h.aborts).toEqual([]);
  }, 180_000);
});

describe("sin actividad simultánea", () => {
  it("borrar el lead deja el chat con leadId y contactId en NULL y conserva los mensajes", async () => {
    const c = await resolveChat({ jid: "573" + randomInt(100_000_000, 1_000_000_000) + "@s.whatsapp.net", pushName: "Contacto" });
    chats.push(c.id);
    await db.waChat.update({ where: { id: c.id }, data: { agentMode: "sales" } });
    const link = (await ensureLeadForChat(c.id))!;
    await recordMessage({ chatId: c.id, waMessageId: randomUUID(), fromMe: false, source: "live", sentAt: new Date(), text: "hola" });
    expect((await deleteLead(req(`/api/crm/leads/${link.leadId}`), params(link.leadId))).status).toBe(200);
    expect(await db.waChat.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({ leadId: null, contactId: null });
    expect(await db.waMessage.count({ where: { chatId: c.id } })).toBe(1);
    const other = await resolveChat({ jid: "573" + randomInt(100_000_000, 1_000_000_000) + "@s.whatsapp.net", pushName: "Otro" });
    chats.push(other.id);
    await db.waChat.update({ where: { id: other.id }, data: { agentMode: "sales" } });
    const link2 = (await ensureLeadForChat(other.id))!;
    expect((await deleteContact(req(`/api/crm/contacts/${link2.contactId}`), params(link2.contactId))).status).toBe(200);
    expect(await db.waChat.findUniqueOrThrow({ where: { id: other.id } })).toMatchObject({ leadId: link2.leadId, contactId: null });
  });
});
