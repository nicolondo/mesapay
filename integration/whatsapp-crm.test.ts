import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { db } from "../src/lib/db";
import { ensureLeadForChat } from "../src/lib/whatsapp/crm";
import { excludeChat, resolveChat, transitionChat } from "../src/lib/whatsapp/store/chats";
import { recordMessage } from "../src/lib/whatsapp/store/messages";

const url = new URL(process.env.DATABASE_URL ?? "postgres://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(url.hostname) || !/^\/[a-z_]*(test|validation)$/.test(url.pathname))
  throw new Error("Isolated local test database required");
let owner: string;
let connection: string | undefined;
const ids: string[] = [];

beforeAll(() => { vi.stubEnv("MESAPAY_SECRET_KEY", randomBytes(32).toString("hex")); });
beforeEach(async () => {
  owner = (await db.user.create({ data: { email: randomUUID() + "@example.invalid", role: "platform_admin", passwordHash: "unused" } })).id;
  connection = (await db.waConnection.create({ data: { ownerUserId: owner } })).id;
});
afterEach(async () => {
  await db.waChat.deleteMany({ where: { id: { in: ids.splice(0) } } });
  if (connection) await db.waConnection.delete({ where: { id: connection } });
  connection = undefined;
  const leads = await db.crmLead.findMany({ where: { createdByUserId: owner }, select: { id: true } });
  await db.crmLead.deleteMany({ where: { id: { in: leads.map(l => l.id) } } });
  await db.user.delete({ where: { id: owner } });
});
afterAll(async () => { vi.unstubAllEnvs(); await db.$disconnect(); });

async function chat() {
  const c = await resolveChat({ jid: "5255" + randomInt(10000000, 99999999) + "@s.whatsapp.net", pushName: "Café" });
  ids.push(c.id);
  return c;
}

it("links the existing contact on activation without creating another prospect", async () => {
  const c = await chat();
  const lead = await db.crmLead.create({ data: { name: "Existing", countryCode: "MX", createdVia: "manual",
    assignedToUserId: owner, createdByUserId: owner, contacts: { create: { name: "A", phone: c.phoneE164 } } }, include: { contacts: true } });
  expect(await transitionChat(c.id, c.version, { agentMode: "support" })).toBe(true);
  expect(await db.waChat.findUnique({ where: { id: c.id } })).toMatchObject({ leadId: lead.id, contactId: lead.contacts[0].id });
  expect(await db.crmLead.count({ where: { createdByUserId: owner } })).toBe(1);
});

it("serializes two calls for the same phone and creates one primary contact", async () => {
  const c = await chat();
  await db.waChat.update({ where: { id: c.id }, data: { agentMode: "sales" } });
  const [a,b] = await Promise.all([ensureLeadForChat(c.id), ensureLeadForChat(c.id)]);
  expect(a).toBeTruthy();
  expect(a).toEqual(b);
  const rows = await db.crmLead.findMany({ where: { createdByUserId: owner }, include: { contacts: true } });
  expect(rows).toMatchObject([{ name: "Café", stage: "nuevo", createdVia: "whatsapp", countryCode: "MX",
    assignedToUserId: owner, contacts: [{ phone: c.phoneE164, isPrimary: true }] }]);
});

it("extends a neutral session, deduplicates events and starts another at six hours of silence", async () => {
  const c = await chat();
  await transitionChat(c.id, c.version, { agentMode: "sales" });
  const now = Date.now();
  const record = (hours: number, fromMe: boolean) => recordMessage({ chatId: c.id, fromMe,
    source: "live", waMessageId: String(hours), sentAt: new Date(now + hours * 3600000), text: "secret" });
  await record(-16, false);
  await record(-11, true);
  await record(-11, true);
  await record(-6, false);
  await record(0, false);
  const rows = await db.crmActivity.findMany({ where: { userId: owner }, orderBy: { createdAt: "asc" } });
  expect(rows).toMatchObject([{ type: "whatsapp", meta: { chatId: c.id, inbound: 2, outbound: 1 } },
    { type: "whatsapp", meta: { inbound: 1, outbound: 0 } }]);
  expect(JSON.stringify(rows)).not.toContain("secret");
  expect((await db.crmLead.findUniqueOrThrow({ where: { id: rows[0].leadId } })).lastActivityAt?.getTime()).toBe(now);
});

it("keeps private, excluded and historical conversations out of the CRM", async () => {
  const c = await chat();
  const msg = { chatId: c.id, sentAt: new Date(), fromMe: false, waMessageId: randomUUID() };
  await recordMessage({ ...msg, source: "live" });
  expect(await ensureLeadForChat(c.id)).toBeNull();
  await db.waChat.update({ where: { id: c.id }, data: { agentMode: "sales" } });
  await recordMessage({ ...msg, waMessageId: randomUUID(), source: "history" });
  await excludeChat(c.id);
  expect(await ensureLeadForChat(c.id)).toBeNull();
  expect(await db.crmLead.count({ where: { createdByUserId: owner } })).toBe(0);
  expect(await db.crmActivity.count({ where: { userId: owner } })).toBe(0);
});

it("N7 reuses the Mexican mobile variant without reassigning the other salesperson", async () => {
  const phone = "+5255" + randomInt(10000000, 99999999);
  const c = await resolveChat({ jid: "521" + phone.slice(3) + "@s.whatsapp.net" });
  ids.push(c.id);
  const seller = await db.user.create({ data: { email: randomUUID() + "@example.invalid", role: "platform_admin", passwordHash: "unused" } });
  const lead = await db.crmLead.create({ data: { name: "MX", countryCode: "MX", createdVia: "manual",
    assignedToUserId: seller.id, createdByUserId: owner, contacts: { create: { name: "A", phone } } } });
  try {
    await transitionChat(c.id, c.version, { agentMode: "sales" });
    expect((await ensureLeadForChat(c.id))?.leadId).toBe(lead.id);
    expect((await db.crmLead.findUniqueOrThrow({ where: { id: lead.id } })).assignedToUserId).toBe(seller.id);
  } finally {
    await db.crmLead.delete({ where: { id: lead.id } });
    await db.user.delete({ where: { id: seller.id } });
  }
});
