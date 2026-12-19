BEGIN;
SET LOCAL lock_timeout='5s';
ALTER TABLE "RappiOrder" ADD COLUMN "firstNameEnc" TEXT;
ALTER TABLE "PlatformConfig" ADD COLUMN "rappiPaused" BOOLEAN NOT NULL DEFAULT false;
COMMIT;
