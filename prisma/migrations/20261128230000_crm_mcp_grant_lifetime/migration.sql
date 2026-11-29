BEGIN;

-- Adding a nullable column without a default sets it to NULL for every existing
-- authorization, including any written by the old color after this migration.
ALTER TABLE "CrmMcpGrant"
  ADD COLUMN "authorizationExpiresAt" TIMESTAMP(3),
  ALTER COLUMN "expiresAt" SET DEFAULT (CURRENT_TIMESTAMP + INTERVAL '30 days');

-- The old Prisma client, its expiry filters and its cron still use "expiresAt".
-- Give existing rows a full old-release compatibility window without changing
-- revocation, token hashes or IDs. The new release never uses this legacy date.
UPDATE "CrmMcpGrant"
SET "expiresAt" = CURRENT_TIMESTAMP + INTERVAL '30 days'
WHERE "expiresAt" < CURRENT_TIMESTAMP + INTERVAL '30 days';

CREATE INDEX "CrmMcpGrant_revokedAt_idx" ON "CrmMcpGrant" ("revokedAt");
CREATE INDEX "CrmMcpToken_rotatedAt_idx" ON "CrmMcpToken" ("rotatedAt");

COMMIT;
