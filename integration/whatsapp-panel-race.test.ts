// Carrera panel ↔ almacén con los handlers reales del panel sobre 12 chats
// pendientes: acción masiva, interruptor/desvinculación, modo, reintento,
// aprobación y un envío del almacén a la vez. Con el orden canónico de
// bloqueos (store/locks.ts) PostgreSQL no debe abortar NINGUNA transacción:
// se cuentan los 40P01/40001 antes de cualquier reintento.
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Role } from "@prisma/client";
import { installPanelErrorReport, panelErrors } from "./whatsapp-panel-harness";
import { db } from "../src/lib/db";
import { resolveChat } from "../src/lib/whatsapp/store/chats";
import { enqueue } from "../src/lib/whatsapp/store/outbox";

const h = vi.hoisted(() => ({ session: null as null | { user: { id: string; role: Role; email: string } }, aborts: [] as string[] }));
vi.mock("@/auth", () => ({ auth: async () => h.session }));
vi.mock("@/lib/secureApi", async importOriginal =>
  (await import("./whatsapp-panel-harness")).withCapture(await importOriginal()));
// El reintento del almacén, con un contador de abortos de PostgreSQL (no de
// PhoneLockConflict, que es un aviso ocupado y no un abort).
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
installPanelErrorReport();

import { POST as agentPost } from "../src/app/api/admin/whatsapp/agent/route";
import { POST as chatsPost } from "../src/app/api/admin/whatsapp/chats/route";
import { PATCH as chatPatch } from "../src/app/api/admin/whatsapp/chats/[id]/route";
import { POST as messagesPost } from "../src/app/api/admin/whatsapp/chats/[id]/messages/route";
import { POST as connectionPost } from "../src/app/api/admin/whatsapp/connection/route";
import { POST as proposalPost } from "../src/app/api/admin/whatsapp/proposals/[id]/route";

const database = new URL(process.env.DATABASE_URL ?? "postgres://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(database.hostname) || !/^\/mesapay_[a-z_]*(?:test|validation)$/.test(database.pathname))
  throw new Error("Isolated local test database required");

let owner = "";
const chats = new Set<string>();

beforeAll(async () => {
  vi.stubEnv("MESAPAY_SECRET_KEY", randomBytes(32).toString("hex"));
  owner = (await db.user.create({ data: { email: `wa-race-${randomUUID()}@example.test`, passwordHash: "x", role: "platform_admin" } })).id;
  h.session = { user: { id: owner, role: "platform_admin", email: "owner@example.test" } };
});
beforeEach(async () => {
  expect(await db.waChat.count()).toBe(0);
  expect(await db.waConnection.count()).toBe(0);
});
// Límites del panel (20 acciones masivas/min): se vacían en cada ronda.
async function clearPanelLimits() {
  const minute = Math.floor(Date.now() / 60_000);
  const keys = ["bulk", "send"].flatMap(b => [minute - 1, minute, minute + 1].map(m =>
    createHash("sha256").update(`wa-panel:${b}:${owner}:${m}`).digest("hex")));
  await db.rateLimitBucket.deleteMany({ where: { key: { in: keys } } });
}
afterEach(async () => {
  await db.waChat.deleteMany({ where: { id: { in: [...chats] } } });
  chats.clear();
  await db.waAuthKey.deleteMany();
  await db.waConnection.deleteMany({ where: { id: "platform" } });
  await db.waAgentSettings.deleteMany({ where: { id: "platform" } });
  await db.auditEvent.deleteMany({ where: { actorUserId: owner } });
  await clearPanelLimits();
  await db.crmLead.deleteMany({ where: { OR: [{ assignedToUserId: owner }, { createdByUserId: owner }] } });
});
afterAll(async () => {
  await db.user.deleteMany({ where: { id: owner } });
  vi.unstubAllEnvs();
  await db.$disconnect();
});

function req(path: string, method: string, body: unknown) {
  return new Request(`http://localhost/api/admin/whatsapp${path}`, {
    method, headers: { host: "localhost", "content-type": "application/json", "x-real-ip": randomUUID() }, body: JSON.stringify(body),
  });
}
const params = <T,>(value: T) => ({ params: Promise.resolve(value) });

describe("carrera panel ↔ almacén", () => {
  it("12 chats, 6 operaciones a la vez, 25 rondas: 0 abortos 40P01/40001 y ningún 500", async () => {
    const statuses: Record<string, number> = {};
    h.aborts.length = 0;
    for (let round = 0; round < 25; round++) {
      await db.waChat.deleteMany({ where: { id: { in: [...chats] } } });
      chats.clear();
      await db.waConnection.deleteMany();
      await clearPanelLimits();
      await db.waConnection.create({ data: { id: "platform", ownerUserId: owner, status: "open", desiredState: "connected", agentEnabled: true, lastHeartbeatAt: new Date() } });
      const list = [];
      for (let k = 0; k < 12; k++) {
        const c = await resolveChat({ jid: "573" + randomInt(100_000_000, 1_000_000_000) + "@s.whatsapp.net", pushName: "C" });
        chats.add(c.id);
        await db.waChat.update({ where: { id: c.id }, data: { agentMode: "sales", agentState: "pending", pendingSince: new Date(), replyDueAt: new Date() } });
        await enqueue({ chatId: c.id, idempotencyKey: randomUUID(), author: "agent", text: "x", status: k % 2 ? "proposed" : "queued" });
        list.push(c);
      }
      const failed = await enqueue({ chatId: list[3].id, idempotencyKey: randomUUID(), author: "owner_panel", text: "y" });
      await db.waOutbox.update({ where: { id: failed.id }, data: { status: "failed" } });
      const prop = await db.waOutbox.findFirstOrThrow({ where: { chatId: list[5].id, status: "proposed" } });
      const v7 = (await db.waChat.findUniqueOrThrow({ where: { id: list[7].id } })).version;
      const ids = list.map(c => c.id).reverse();
      const ops: [string, Promise<Response | unknown>][] = [
        ["bulk", chatsPost(req("/chats", "POST", { ids, action: round % 2 ? "exclude" : "off" }))],
        [round % 3 ? "unlink" : "agent_off", round % 3
          ? connectionPost(req("/connection", "POST", { action: "unlink", confirm: true }))
          : agentPost(req("/agent", "POST", { enabled: false }))],
        ["mode", chatPatch(req(`/chats/${list[7].id}`, "PATCH", { action: "mode", version: v7, mode: "off" }), params({ id: list[7].id }))],
        ["retry", messagesPost(req(`/chats/${list[3].id}/messages`, "POST", { idempotencyKey: randomUUID(), retryOf: failed.id }), params({ id: list[3].id }))],
        ["approve", proposalPost(req(`/proposals/${prop.id}`, "POST", { action: "approve" }), params({ id: prop.id }))],
        ["store_enqueue", enqueue({ chatId: list[9].id, idempotencyKey: randomUUID(), author: "owner_panel", text: "z" }).then(() => null, e => e)],
      ];
      const results = await Promise.all(ops.map(([, p]) => p));
      for (const [n, result] of results.entries()) {
        if (result instanceof Response) {
          const body = await result.clone().json();
          const key = `${ops[n][0]}:${result.status}${body?.error ? ":" + body.error : ""}`;
          statuses[key] = (statuses[key] ?? 0) + 1;
        }
      }
    }
    expect(h.aborts, JSON.stringify(statuses)).toEqual([]);
    expect(panelErrors()).toEqual([]);
    expect(Object.keys(statuses).filter(k => /:5\d\d|operation_conflict/.test(k))).toEqual([]);
  }, 120_000);
});
