BEGIN;
SET LOCAL lock_timeout='5s';
ALTER TYPE "RappiState" ADD VALUE 'discarded';
ALTER TABLE "RappiOrder" ADD COLUMN "actedBy" TEXT;
COMMIT;
