BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "WaChat" ADD COLUMN "identityConflictAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "WaHistoryBatch" (
    "id" TEXT NOT NULL,
    "jid" TEXT NOT NULL,
    "altJid" TEXT,
    "payloadEnc" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WaHistoryBatch_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "WaHistoryBatch_createdAt_id_idx" ON "WaHistoryBatch"("createdAt", "id");

-- CreateIndex
CREATE INDEX "WaHistoryBatch_jid_idx" ON "WaHistoryBatch"("jid");

-- CreateIndex
CREATE INDEX "WaHistoryBatch_altJid_idx" ON "WaHistoryBatch"("altJid");

COMMIT;
