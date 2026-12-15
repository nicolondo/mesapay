BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TYPE "WaConnectionError" ADD VALUE 'auth_retry_exhausted';
ALTER TABLE "WaConnection"
  ADD COLUMN "failedBatchCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "authFailureCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "authRetryAt" TIMESTAMP(3);
ALTER TABLE "WaHistoryBatch" ADD COLUMN "failedAt" TIMESTAMP(3),
  ADD COLUMN "firstSentAt" TIMESTAMP(3);
CREATE INDEX "WaHistoryBatch_live_failedAt_firstSentAt_idx" ON "WaHistoryBatch"("live", "failedAt", "firstSentAt");
ALTER TABLE "WaMessage" ADD COLUMN "revokedAt" TIMESTAMP(3);
COMMIT;
