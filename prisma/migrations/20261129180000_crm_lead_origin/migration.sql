BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TYPE "CrmLeadChannel" AS ENUM ('manual', 'import', 'mcp');
CREATE TYPE "CrmLeadDataSource" AS ENUM ('apollo', 'web_research', 'directory', 'referral', 'other');

ALTER TABLE "CrmLead"
  ADD COLUMN "createdVia" "CrmLeadChannel",
  ADD COLUMN "dataSource" "CrmLeadDataSource" NOT NULL DEFAULT 'other';

-- #662 has always recorded the new lead's ID. Edits and duplicate warnings
-- are not creation evidence. The free text only identifies Apollo or CSV.
UPDATE "CrmLead" AS l
SET "createdVia" = CASE
      WHEN l.id IN (
        SELECT COALESCE(a.diff->>'resourceId', a."targetId") FROM "AuditEvent" AS a
        WHERE a.kind = 'crm.mcp.write' AND a.diff->>'tool' = 'crear_prospecto'
      ) THEN 'mcp'
      WHEN l.source = 'csv' THEN 'import'
      ELSE 'manual' END::"CrmLeadChannel",
    "dataSource" = CASE WHEN l.source ILIKE '%apollo%' THEN 'apollo' ELSE 'other' END::"CrmLeadDataSource"
WHERE l."createdVia" IS NULL;

-- During blue/green or rollback the old writer omits createdVia. An explicit
-- channel from the new writer bypasses this legacy text inference entirely.
CREATE FUNCTION crm_legacy_lead_origin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."createdVia" := CASE WHEN NEW.source = 'csv' THEN 'import' ELSE 'manual' END::"CrmLeadChannel";
  IF NEW.source ILIKE '%apollo%' THEN NEW."dataSource" := 'apollo'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER crm_legacy_lead_origin BEFORE INSERT ON "CrmLead"
  FOR EACH ROW WHEN (NEW."createdVia" IS NULL) EXECUTE FUNCTION crm_legacy_lead_origin();
ALTER TABLE "CrmLead" ALTER COLUMN "createdVia" SET NOT NULL;

-- The old MCP writes its audit in the very same transaction as the lead.
-- Its fields array does not contain createdVia. New writes need no update.
CREATE FUNCTION crm_legacy_mcp_origin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE "CrmLead" SET "createdVia" = 'mcp'
  WHERE id = COALESCE(NEW.diff->>'resourceId', NEW."targetId");
  RETURN NEW;
END;
$$;
CREATE TRIGGER crm_legacy_mcp_origin AFTER INSERT ON "AuditEvent"
  FOR EACH ROW WHEN (NEW.kind = 'crm.mcp.write' AND NEW.diff->>'tool' = 'crear_prospecto'
    AND NOT (COALESCE(NEW.diff->'fields', '[]'::jsonb) ? 'createdVia'))
  EXECUTE FUNCTION crm_legacy_mcp_origin();
COMMIT;
