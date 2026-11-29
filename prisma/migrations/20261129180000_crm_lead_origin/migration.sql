BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TYPE "CrmLeadChannel" AS ENUM ('manual', 'import', 'mcp');
CREATE TYPE "CrmLeadDataSource" AS ENUM ('apollo', 'web_research', 'directory', 'referral', 'other');

ALTER TABLE "CrmLead"
  ADD COLUMN "createdVia" "CrmLeadChannel",
  ADD COLUMN "dataSource" "CrmLeadDataSource" NOT NULL DEFAULT 'other';

-- Shared by the backfill and inserts from the previous color. Decompose the
-- free text before stripping combining accents, without a database extension.
CREATE FUNCTION crm_legacy_data_source(detail text) RETURNS "CrmLeadDataSource"
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN folded LIKE '%apollo%' THEN 'apollo'
    WHEN folded ~ '(directorio|guia institucional)' THEN 'directory'
    WHEN folded ~ '(investigacion|sitio oficial|perfil empresarial)' THEN 'web_research'
    ELSE 'other'
  END::"CrmLeadDataSource"
  FROM (SELECT lower(regexp_replace(normalize(coalesce(detail, ''), NFD),
                                    U&'[\0300-\036F]', '', 'g')) AS folded) AS normalized;
$$;

-- #662 has always recorded the new lead's ID. Edits and duplicate warnings
-- are not creation evidence.
UPDATE "CrmLead" AS l
SET "createdVia" = CASE
      WHEN l.id IN (
        SELECT COALESCE(a.diff->>'resourceId', a."targetId") FROM "AuditEvent" AS a
        WHERE a.kind = 'crm.mcp.write' AND a.diff->>'tool' = 'crear_prospecto'
      ) THEN 'mcp'
      WHEN l.source = 'csv' THEN 'import'
      ELSE 'manual' END::"CrmLeadChannel",
    "dataSource" = crm_legacy_data_source(l.source)
WHERE l."createdVia" IS NULL;

-- During blue/green or rollback the old writer omits createdVia. An explicit
-- channel from the new writer bypasses this legacy text inference entirely.
CREATE FUNCTION crm_legacy_lead_origin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."createdVia" := CASE WHEN NEW.source = 'csv' THEN 'import' ELSE 'manual' END::"CrmLeadChannel";
  NEW."dataSource" := crm_legacy_data_source(NEW.source);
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
