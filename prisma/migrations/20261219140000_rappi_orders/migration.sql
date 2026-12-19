BEGIN;
SET LOCAL lock_timeout='5s';
-- CreateEnum
CREATE TYPE "RappiState" AS ENUM ('scheduled', 'pending', 'taking', 'rejecting', 'taken', 'accepted', 'notifying', 'ready', 'rejected', 'cancelled', 'expired');

-- AlterEnum
ALTER TYPE "PaymentMethod" ADD VALUE 'rappi';

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "isRappi" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "RappiStore" (
    "id" TEXT NOT NULL,
    "restaurantId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "webhookSecretEnc" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "autoAccept" BOOLEAN NOT NULL DEFAULT false,
    "pollEnabled" BOOLEAN NOT NULL DEFAULT false,
    "consumeStock" BOOLEAN NOT NULL DEFAULT false,
    "deadlineMinutes" INTEGER NOT NULL DEFAULT 4,
    "cookingMinutes" INTEGER NOT NULL DEFAULT 15,
    "lastPollAt" TIMESTAMP(3),

    CONSTRAINT "RappiStore_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RappiOrder" (
    "id" TEXT NOT NULL,
    "storeKey" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "state" "RappiState" NOT NULL,
    "orderId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deadlineAt" TIMESTAMP(3),
    "takenAt" TIMESTAMP(3),
    "readyAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "rejectedAt" TIMESTAMP(3),
    "cancellation" TEXT,
    "cookingMinutes" INTEGER,
    "rejection" TEXT,
    "attempt" TEXT,
    "attemptedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "readyAttempts" INTEGER NOT NULL DEFAULT 0,
    "consumeStock" BOOLEAN NOT NULL DEFAULT false,
    "deliveryMethod" TEXT,
    "paymentMethod" TEXT,
    "restaurantCash" BOOLEAN NOT NULL DEFAULT false,
    "totals" JSONB,
    "discounts" JSONB,
    "deliveryDiscount" JSONB,
    "items" JSONB,
    "placeAt" TEXT,
    "minMinutes" INTEGER,
    "maxMinutes" INTEGER,

    CONSTRAINT "RappiOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RappiEvent" (
    "id" TEXT NOT NULL,
    "storeKey" TEXT NOT NULL,
    "externalId" TEXT,
    "kind" TEXT NOT NULL,
    "rawEnc" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "result" TEXT NOT NULL,

    CONSTRAINT "RappiEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RappiMapping" (
    "id" TEXT NOT NULL,
    "restaurantId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "by" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "scope" TEXT NOT NULL DEFAULT '',
    "menuItemId" TEXT NOT NULL,
    "modifierId" TEXT,
    "optionLabel" TEXT,

    CONSTRAINT "RappiMapping_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "RappiStore_storeId_key" ON "RappiStore"("storeId");

-- CreateIndex
CREATE INDEX "RappiStore_restaurantId_idx" ON "RappiStore"("restaurantId");

-- CreateIndex
CREATE UNIQUE INDEX "RappiOrder_orderId_key" ON "RappiOrder"("orderId");

-- CreateIndex
CREATE INDEX "RappiOrder_storeKey_state_updatedAt_idx" ON "RappiOrder"("storeKey", "state", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "RappiOrder_storeKey_externalId_key" ON "RappiOrder"("storeKey", "externalId");

-- CreateIndex
CREATE INDEX "RappiEvent_storeKey_externalId_receivedAt_idx" ON "RappiEvent"("storeKey", "externalId", "receivedAt");

-- CreateIndex
CREATE INDEX "RappiMapping_menuItemId_idx" ON "RappiMapping"("menuItemId");

-- CreateIndex
CREATE UNIQUE INDEX "RappiMapping_restaurantId_kind_scope_by_value_key" ON "RappiMapping"("restaurantId", "kind", "scope", "by", "value");

-- AddForeignKey
ALTER TABLE "RappiStore" ADD CONSTRAINT "RappiStore_restaurantId_fkey" FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RappiOrder" ADD CONSTRAINT "RappiOrder_storeKey_fkey" FOREIGN KEY ("storeKey") REFERENCES "RappiStore"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RappiOrder" ADD CONSTRAINT "RappiOrder_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RappiEvent" ADD CONSTRAINT "RappiEvent_storeKey_fkey" FOREIGN KEY ("storeKey") REFERENCES "RappiStore"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RappiMapping" ADD CONSTRAINT "RappiMapping_restaurantId_fkey" FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RappiMapping" ADD CONSTRAINT "RappiMapping_menuItemId_fkey" FOREIGN KEY ("menuItemId") REFERENCES "MenuItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
