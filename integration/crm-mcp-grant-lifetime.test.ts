import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, expect, it } from "vitest";
import { db } from "../src/lib/db";
import { purgeCrmCredentials } from "../src/lib/crm/mcp/maintenance";

const target = new URL(
  process.env.DATABASE_URL ?? "postgres://localhost/invalid",
);
if (
  !["localhost", "127.0.0.1"].includes(target.hostname) ||
  !target.pathname.endsWith("_test")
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
        data: { ...grantData, revokedAt: cutoff },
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
