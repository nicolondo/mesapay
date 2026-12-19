BEGIN;
SET LOCAL lock_timeout='5s';

ALTER TABLE "RappiOrder"
  ADD COLUMN "decisionActor" TEXT,
  ADD COLUMN "decisionDevice" TEXT,
  ADD COLUMN "noticeAck" TEXT NOT NULL DEFAULT '';

COMMIT;
