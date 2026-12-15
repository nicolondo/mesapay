BEGIN;
SET LOCAL lock_timeout='5s';
ALTER TABLE "DinerMagicLink" ADD COLUMN "recipientHash" TEXT;
ALTER TABLE "Diner"
  ADD COLUMN "emailVerifiedAt" TIMESTAMP(3),
  ADD COLUMN "billingCustomerId" TEXT,
  ADD COLUMN "verifiedCustomerHash" TEXT;
CREATE INDEX "Diner_billingCustomerId_idx" ON "Diner"("billingCustomerId");
ALTER TABLE "Diner" ADD CONSTRAINT "Diner_billingCustomerId_fkey"
  FOREIGN KEY ("billingCustomerId") REFERENCES "BillingCustomer"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
COMMIT;
