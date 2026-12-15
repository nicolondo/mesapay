BEGIN;
SET LOCAL lock_timeout='5s';

ALTER TABLE "User" ADD COLUMN "emailLocale" TEXT;

CREATE TABLE "AiModelCatalog" (
  "scope" TEXT PRIMARY KEY,
  "models" JSONB NOT NULL,
  "selections" JSONB NOT NULL,
  "checkedAt" TIMESTAMP(3),
  "lastAttemptAt" TIMESTAMP(3),
  "refreshingUntil" TIMESTAMP(3),
  "failedSince" TIMESTAMP(3),
  "alertedAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "AiModelPreference" (
  "usage" TEXT PRIMARY KEY,
  "model" TEXT NOT NULL
);
CREATE TABLE "AiModelEvent" (
  "id" TEXT PRIMARY KEY,
  "scope" TEXT NOT NULL,
  "usage" TEXT NOT NULL,
  "preferred" TEXT NOT NULL,
  "effective" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "claimedAt" TIMESTAMP(3),
  "sentAt" TIMESTAMP(3)
);
CREATE INDEX "AiModelEvent_createdAt_idx" ON "AiModelEvent"("createdAt");
COMMIT;
