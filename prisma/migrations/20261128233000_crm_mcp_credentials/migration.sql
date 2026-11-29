BEGIN;
SET LOCAL lock_timeout = '5s';

-- Serialize the snapshot/backfill with both old-color writers.
LOCK TABLE "User" IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE "CrmMcpGrant" ADD COLUMN "sessionVersion" INTEGER NOT NULL DEFAULT 0;
UPDATE "CrmMcpGrant" g SET "sessionVersion" = u."sessionVersion"
FROM "User" u WHERE u.id = g."userId" AND g."sessionVersion" <> u."sessionVersion";

-- Preserve the newest redeemed authorization where a pair already has several.
WITH ranked AS (
  SELECT g.id, row_number() OVER (
    PARTITION BY g."userId", g."clientId"
    ORDER BY EXISTS (SELECT 1 FROM "CrmMcpToken" t WHERE t."grantId" = g.id) DESC,
             g."createdAt" DESC, g.id DESC
  ) AS position FROM "CrmMcpGrant" g WHERE g."revokedAt" IS NULL
)
UPDATE "CrmMcpGrant" g SET "revokedAt" = CURRENT_TIMESTAMP
FROM ranked WHERE ranked.id = g.id AND ranked.position > 1;

CREATE UNIQUE INDEX "CrmMcpGrant_one_live_pair" ON "CrmMcpGrant" ("userId", "clientId")
WHERE "revokedAt" IS NULL;

-- Both colors insert grants. Lock the same parent row as credential changes so
-- concurrent consents and invalidations see one another in commit order.
CREATE FUNCTION mesapay_prepare_crm_grant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT "sessionVersion" INTO STRICT NEW."sessionVersion"
    FROM "User" WHERE id = NEW."userId" FOR NO KEY UPDATE;
  IF NEW."revokedAt" IS NULL THEN
    UPDATE "CrmMcpGrant" SET "revokedAt" = CURRENT_TIMESTAMP
    WHERE "userId" = NEW."userId" AND "clientId" = NEW."clientId" AND "revokedAt" IS NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER prepare_crm_grant BEFORE INSERT ON "CrmMcpGrant"
FOR EACH ROW EXECUTE FUNCTION mesapay_prepare_crm_grant();

-- The existing BEFORE UPDATE trigger advances sessionVersion. AFTER UPDATE
-- also catches explicit version bumps from future credential-writing paths.
CREATE FUNCTION mesapay_revoke_crm_sessions() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE affected integer;
BEGIN
  UPDATE "CrmMcpGrant" SET "revokedAt" = CURRENT_TIMESTAMP
  WHERE "userId" = NEW.id AND "revokedAt" IS NULL;
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected > 0 THEN
    INSERT INTO "AuditEvent" (id, "actorEmail", "actorRole", kind, summary, "targetType", "targetId", diff)
    VALUES (gen_random_uuid()::text, 'system', 'system', 'crm.mcp.session_revoked',
            'crm.mcp.session_revoked', 'user', NEW.id,
            jsonb_build_object('count', affected, 'sessionVersion', NEW."sessionVersion"));
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER revoke_crm_sessions AFTER UPDATE ON "User"
FOR EACH ROW WHEN (NEW."sessionVersion" IS DISTINCT FROM OLD."sessionVersion")
EXECUTE FUNCTION mesapay_revoke_crm_sessions();

COMMIT;
