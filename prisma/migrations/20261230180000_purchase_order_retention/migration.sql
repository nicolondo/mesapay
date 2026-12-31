BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE "PurchaseOrderRetention" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "purchaseOrderId" TEXT NOT NULL REFERENCES "PurchaseOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "restaurantId" TEXT NOT NULL REFERENCES "Restaurant"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "conceptId" TEXT REFERENCES "RetentionConcept"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    "kind" TEXT NOT NULL,
    "name" TEXT,
    "rateBps" INTEGER,
    "ratePpm" INTEGER,
    "base" TEXT NOT NULL,
    "baseCents" BIGINT NOT NULL CHECK ("baseCents" BETWEEN 0 AND 9007199254740991),
    "amountCents" BIGINT NOT NULL CHECK ("amountCents" BETWEEN 1 AND 9007199254740991),
    "accountCode" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "PurchaseOrderRetention_purchaseOrderId_idx" ON "PurchaseOrderRetention" ("purchaseOrderId");
CREATE INDEX "PurchaseOrderRetention_restaurantId_idx" ON "PurchaseOrderRetention" ("restaurantId");
CREATE INDEX "PurchaseOrderRetention_conceptId_idx" ON "PurchaseOrderRetention" ("conceptId");

COMMIT;
