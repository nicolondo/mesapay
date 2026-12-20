BEGIN;
SET LOCAL lock_timeout='5s';
-- AlterEnum
ALTER TYPE "RappiState" ADD VALUE 'unreadable';

-- AlterTable
ALTER TABLE "PlatformConfig" ADD COLUMN     "rappiSecretsEnc" TEXT;

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "rappiPartnerCents" INTEGER,
ADD COLUMN     "rappiProductsCents" INTEGER;

-- AlterTable
ALTER TABLE "RappiStore" ADD COLUMN     "eventSecretsEnc" TEXT,
ALTER COLUMN "webhookSecretEnc" DROP NOT NULL;

-- AlterTable
ALTER TABLE "RappiOrder" ADD COLUMN     "partialItems" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- AlterTable
ALTER TABLE "RappiEvent" ALTER COLUMN "rawEnc" DROP NOT NULL;

-- CreateIndex
CREATE INDEX "RappiEvent_receivedAt_idx" ON "RappiEvent"("receivedAt");

COMMIT;
