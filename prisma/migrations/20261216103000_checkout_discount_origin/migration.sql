BEGIN;
SET LOCAL lock_timeout='5s';
ALTER TABLE "Order"
  ADD COLUMN "checkoutDiscountKey" TEXT,
  ADD COLUMN "priorDinerDiscountBps" INTEGER,
  ADD COLUMN "priorDinerCustomerId" TEXT,
  ADD CONSTRAINT "Order_priorDinerCustomerId_fkey"
    FOREIGN KEY ("priorDinerCustomerId") REFERENCES "BillingCustomer"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
COMMIT;
