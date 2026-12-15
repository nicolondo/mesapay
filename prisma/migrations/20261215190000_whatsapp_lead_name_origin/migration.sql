BEGIN;
SET LOCAL lock_timeout = '5s';
-- No inferir el origen de nombres en prospectos existentes.
ALTER TABLE "CrmLead" ADD COLUMN "waAutoNameHash" TEXT;
COMMIT;
