BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE "WaConnection" ADD COLUMN "disconnectRequestedAt" TIMESTAMP(3);
ALTER TABLE "WaOutbox" ADD COLUMN "typingAt" TIMESTAMP(3);
ALTER TABLE "WaHistoryBatch" ADD COLUMN "live" BOOLEAN NOT NULL DEFAULT false;
COMMIT;
