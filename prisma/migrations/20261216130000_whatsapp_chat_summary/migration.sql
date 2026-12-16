-- Resumen cifrado por chat de WhatsApp (apagado por defecto) y registro
-- de sus actualizaciones. Aditiva: sin reescritura de filas existentes.
BEGIN;
SET LOCAL lock_timeout='5s';

CREATE TYPE "WaSummaryOutcome" AS ENUM ('updated', 'failed', 'superseded');

ALTER TABLE "WaAgentSettings"
  ADD COLUMN "summariesEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "summaryDailyLimit" INTEGER NOT NULL DEFAULT 100,
  ADD COLUMN "summaryGeneration" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "WaSummaryRun" (
    "id" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "outcome" "WaSummaryOutcome",
    "messagesIn" INTEGER NOT NULL DEFAULT 0,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheReadTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheWriteTokens" INTEGER NOT NULL DEFAULT 0,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    CONSTRAINT "WaSummaryRun_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "WaSummaryRun_chatId_startedAt_idx" ON "WaSummaryRun"("chatId", "startedAt");
CREATE INDEX "WaSummaryRun_startedAt_idx" ON "WaSummaryRun"("startedAt");

ALTER TABLE "WaSummaryRun" ADD CONSTRAINT "WaSummaryRun_chatId_fkey"
  FOREIGN KEY ("chatId") REFERENCES "WaChat"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
