BEGIN;
SET LOCAL lock_timeout='5s';
ALTER TABLE "StockMovement" ADD COLUMN "mergedFromIngredientId" TEXT;
COMMIT;
