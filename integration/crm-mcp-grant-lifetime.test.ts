import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, expect, it, vi } from "vitest";
import { db } from "../src/lib/db";
import { purgeCrmCredentials } from "../src/lib/crm/mcp/maintenance";

import { authenticate, exchange, issueCode } from "../src/lib/crm/mcp/oauth";
import { digest, secret } from "../src/lib/crm/mcp/protocol";
vi.mock("@/auth", () => ({ auth: vi.fn() }));

const target = new URL(
  process.env.DATABASE_URL ?? "postgres://localhost/invalid",
);
if (
  !["localhost", "127.0.0.1"].includes(target.hostname) ||
  !/^\/mesapay_.*(?:test|validation)$/.test(target.pathname)
)
  throw new Error("Isolated local test database required");

afterAll(() => db.$disconnect());

it("migrates existing grants and accepts both writers during the color change", async () => {
  const migration = readFileSync(
    new URL(
      "../prisma/migrations/20261128230000_crm_mcp_grant_lifetime/migration.sql",
      import.meta.url,
    ),
    "utf8",
  );
  await db.$transaction(async (tx) => {
    // Temporary tables shadow the originals only on this connection.
    await tx.$executeRaw`CREATE TEMP TABLE "CrmMcpGrant" (
      id TEXT PRIMARY KEY, "expiresAt" TIMESTAMP(3) NOT NULL, "revokedAt" TIMESTAMP(3)
    ) ON COMMIT DROP`;
    await tx.$executeRaw`CREATE TEMP TABLE "CrmMcpToken" ("rotatedAt" TIMESTAMP(3)) ON COMMIT DROP`;
    await tx.$executeRaw`INSERT INTO "CrmMcpGrant" VALUES
      ('existing', CURRENT_TIMESTAMP - interval '1 day', NULL),
      ('revoked', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`;
    // CI applies the full file with npm run db:migrate. Replay its statements
    // here inside the test transaction on pre-migration rows.
    const sql = migration
      .replace(/^--.*$/gm, "")
      .split(";")
      .map((s) => s.trim());
    for (const statement of sql.filter(
      (s) => s && s !== "BEGIN" && s !== "COMMIT",
    ))
      await tx.$executeRawUnsafe(statement);
    await tx.$executeRaw`INSERT INTO "CrmMcpGrant" (id, "expiresAt") VALUES ('old-writer', CURRENT_TIMESTAMP + interval '30 days')`;
    await tx.$executeRaw`INSERT INTO "CrmMcpGrant" (id, "authorizationExpiresAt") VALUES ('new-writer', NULL)`;
    expect(
      await tx.$queryRaw`SELECT id FROM "CrmMcpGrant"
      WHERE "authorizationExpiresAt" IS NULL ORDER BY id`,
    ).toEqual([
      { id: "existing" },
      { id: "new-writer" },
      { id: "old-writer" },
      { id: "revoked" },
    ]);
    expect(
      await tx.$queryRaw`SELECT id FROM "CrmMcpGrant" WHERE "revokedAt" IS NULL
      AND "expiresAt" > CURRENT_TIMESTAMP ORDER BY id`,
    ).toEqual([{ id: "existing" }, { id: "new-writer" }, { id: "old-writer" }]);
    expect(
      await tx.$executeRaw`DELETE FROM "CrmMcpGrant" WHERE "expiresAt" <= CURRENT_TIMESTAMP`,
    ).toBe(0);
  });
});

it("retains live grants and current refresh tokens, and purges only beyond the retention boundary", async () => {
  const now = new Date(),
    cutoff = new Date(now.getTime() - 90 * 86400_000);
  const older = new Date(cutoff.getTime() - 1);
  const rollback = new Error("rollback isolated maintenance fixtures");
  await expect(
    db.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email: randomUUID() + "@example.invalid",
          role: "platform_admin",
          passwordHash: "test-only",
        },
      });
      const client = await tx.crmMcpClient.create({
        data: { name: "CRM retention", redirectUris: [], createdAt: older },
      });
      const grantData = {
        userId: user.id,
        clientId: client.id,
        createdAt: older,
        legacyExpiresAt: older,
      };
      const live = await tx.crmMcpGrant.create({ data: grantData });
      const recent = await tx.crmMcpGrant.create({
        data: {
          ...grantData,
          revokedAt: cutoff,
          tokens: {
            create: {
              accessHash: randomUUID(),
              refreshHash: randomUUID(),
              accessExpiresAt: older,
            },
          },
        },
      });
      const expired = await tx.crmMcpGrant.create({
        data: { ...grantData, revokedAt: older },
      });
      const refresh = async (rotatedAt: Date | null) =>
        tx.crmMcpToken.create({
          data: {
            accessHash: randomUUID(),
            refreshHash: randomUUID(),
            accessExpiresAt: older,
            grantId: live.id,
            rotatedAt,
          },
        });
      const current = await refresh(null),
        boundary = await refresh(cutoff);
      await refresh(older);
      await purgeCrmCredentials(now, tx);
      expect(
        await tx.crmMcpToken.findMany({
          where: { grantId: live.id },
          select: { refreshHash: true },
        }),
      ).toEqual(
        expect.arrayContaining([
          { refreshHash: current.refreshHash },
          { refreshHash: boundary.refreshHash },
        ]),
      );
      expect(await tx.crmMcpToken.count({ where: { grantId: live.id } })).toBe(
        2,
      );
      expect(
        await tx.crmMcpGrant.count({
          where: { id: { in: [live.id, recent.id] } },
        }),
      ).toBe(2);
      expect(await tx.crmMcpGrant.count({ where: { id: expired.id } })).toBe(0);
      expect(await tx.crmMcpClient.count({ where: { id: client.id } })).toBe(1);
      throw rollback;
    }),
  ).rejects.toBe(rollback);
});

it("serializes repeat consents, authenticates a decades-old grant and revokes every client atomically on a password change", async () => {
  const user = await db.user.create({
    data: {
      email: randomUUID() + "@example.invalid",
      passwordHash: "fixture",
      role: "platform_admin",
      sessionVersion: 4,
    },
  });
  const redirect = "https://example.invalid/callback";
  const clients: string[] = [];
  try {
    for (let i = 0; i < 2; i++)
      clients.push(
        (
          await db.crmMcpClient.create({
            data: { name: "session fixture", redirectUris: [redirect] },
          })
        ).id,
      );
    const verifier = secret();
    const authorize = (client: string, version: number) =>
      issueCode(
        user.id,
        version,
        {
          client_id: client,
          redirect_uri: redirect,
          state: "state",
          response_type: "code",
          code_challenge_method: "S256",
          code_challenge: digest(verifier),
        },
        "es",
      );
    const codes = await Promise.all([
      authorize(clients[0], 4),
      authorize(clients[0], 4),
    ]);
    expect(codes.every(Boolean)).toBe(true);
    const grants = await db.crmMcpGrant.findMany({
      where: { userId: user.id },
      include: { code: true },
    });
    const live = grants.filter((g) => !g.revokedAt);
    expect(grants).toHaveLength(2);
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({
      sessionVersion: 4,
      authorizationExpiresAt: null,
    });
    const code = codes.find((c) => c && digest(c) === live[0].code?.hash)!;
    await db.crmMcpGrant.update({
      where: { id: live[0].id },
      data: {
        createdAt: new Date("1970-01-01T00:00:00Z"),
        legacyExpiresAt: new Date("1970-02-01T00:00:00Z"),
      },
    });
    const pair = await exchange(
      new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        client_id: clients[0],
        redirect_uri: redirect,
      }),
    );
    expect(pair).not.toBeNull();
    expect(await authenticate(pair!.access_token)).toMatchObject({
      grantId: live[0].id,
    });
    expect(await authorize(clients[1], 4)).toBeTruthy();

    const audit = { targetId: user.id, kind: "crm.mcp.session_revoked" };
    const rollback = new Error("rollback password change");
    await expect(
      db.$transaction(async (tx) => {
        await tx.user.update({
          where: { id: user.id },
          data: { passwordHash: "replacement" },
        });
        expect(
          await tx.crmMcpGrant.count({
            where: { userId: user.id, revokedAt: null },
          }),
        ).toBe(0);
        expect(await tx.auditEvent.count({ where: audit })).toBe(1);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(await db.auditEvent.count({ where: audit })).toBe(0);
    expect(await authenticate(pair!.access_token)).toMatchObject({
      grantId: live[0].id,
    });

    await db.user.update({
      where: { id: user.id },
      data: { passwordHash: "replacement" },
    });
    expect(await db.auditEvent.findFirst({ where: audit })).toMatchObject({
      diff: { count: 2, sessionVersion: 5 },
    });
    expect(await authenticate(pair!.access_token)).toBeNull();
    expect(
      await exchange(
        new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: pair!.refresh_token,
          client_id: clients[0],
        }),
      ),
    ).toBeNull();
    expect(await authorize(clients[0], 4)).toBeNull();
    expect(await authorize(clients[0], 5)).toBeTruthy();
  } finally {
    await db.auditEvent.deleteMany({
      where: { targetId: user.id, kind: "crm.mcp.session_revoked" },
    });
    await db.user.delete({ where: { id: user.id } });
    await db.crmMcpClient.deleteMany({ where: { id: { in: clients } } });
  }
});

it("purges abandoned consents after a full day of grace and frees their old clients", async () => {
  const now = new Date();
  const age = (hours: number) => new Date(now.getTime() - hours * 3600_000);
  const rollback = new Error("rollback pending grant fixtures");
  await expect(
    db.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email: randomUUID() + "@example.invalid",
          role: "platform_admin",
          passwordHash: "fixture",
        },
      });
      const pending = async (hours: number, keepCode: boolean) => {
        const client = await tx.crmMcpClient.create({
          data: { name: "pending", redirectUris: [], createdAt: age(24 * 35) },
        });
        return tx.crmMcpGrant.create({
          data: {
            userId: user.id,
            clientId: client.id,
            createdAt: new Date(age(hours).getTime() - 300_000),
            code: keepCode
              ? {
                  create: {
                    hash: secret(),
                    redirectUri: "https://example.invalid",
                    challenge: secret(),
                    expiresAt: age(hours),
                  },
                }
              : undefined,
          },
        });
      };
      const old = await pending(25, true),
        swept = await pending(25, false),
        fresh = await pending(1, true);
      await purgeCrmCredentials(now, tx);
      expect(
        await tx.crmMcpGrant.count({
          where: { id: { in: [old.id, swept.id] } },
        }),
      ).toBe(0);
      expect(
        await tx.crmMcpClient.count({
          where: { id: { in: [old.clientId, swept.clientId] } },
        }),
      ).toBe(0);
      expect(await tx.crmMcpGrant.count({ where: { id: fresh.id } })).toBe(1);
      throw rollback;
    }),
  ).rejects.toBe(rollback);
});
