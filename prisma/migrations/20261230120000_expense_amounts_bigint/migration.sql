-- Un ALTER por tabla. PostgreSQL conserva los DEFAULT y vuelve a enlazar
-- los tres CHECK de ExpenseLine (sus sumas ya se hacían en bigint).
-- El comprobante y el documento soporte también pueden proceder de un gasto.
-- Mismo rango de lectura exacta que JournalLine (ledgerCents.ts).
BEGIN;
SET LOCAL lock_timeout='5s';

ALTER TABLE "SupplierPayment"
  ALTER COLUMN "amountCents" TYPE BIGINT,
  ALTER COLUMN "purchaseCents" TYPE BIGINT,
  ALTER COLUMN "expenseCents" TYPE BIGINT,
  ALTER COLUMN "advanceCents" TYPE BIGINT,
  ALTER COLUMN "creditAppliedCents" TYPE BIGINT,
  ADD CONSTRAINT "SupplierPayment_amountCents_safe_integer" CHECK ("amountCents" BETWEEN -9007199254740991 AND 9007199254740991),
  ADD CONSTRAINT "SupplierPayment_purchaseCents_safe_integer" CHECK ("purchaseCents" BETWEEN -9007199254740991 AND 9007199254740991),
  ADD CONSTRAINT "SupplierPayment_expenseCents_safe_integer" CHECK ("expenseCents" BETWEEN -9007199254740991 AND 9007199254740991),
  ADD CONSTRAINT "SupplierPayment_advanceCents_safe_integer" CHECK ("advanceCents" BETWEEN -9007199254740991 AND 9007199254740991),
  ADD CONSTRAINT "SupplierPayment_creditAppliedCents_safe_integer" CHECK ("creditAppliedCents" BETWEEN -9007199254740991 AND 9007199254740991);

ALTER TABLE "Expense"
  ALTER COLUMN "amountCents" TYPE BIGINT,
  ALTER COLUMN "baseCents" TYPE BIGINT,
  ALTER COLUMN "discountCents" TYPE BIGINT,
  ALTER COLUMN "ivaCents" TYPE BIGINT,
  ALTER COLUMN "incCents" TYPE BIGINT,
  ALTER COLUMN "retefuenteCents" TYPE BIGINT,
  ALTER COLUMN "reteIvaCents" TYPE BIGINT,
  ALTER COLUMN "reteIcaCents" TYPE BIGINT,
  ALTER COLUMN "payableCents" TYPE BIGINT,
  ALTER COLUMN "footerDiscountCents" TYPE BIGINT,
  ALTER COLUMN "paidCents" TYPE BIGINT,
  ADD CONSTRAINT "Expense_amountCents_safe_integer" CHECK ("amountCents" BETWEEN -9007199254740991 AND 9007199254740991),
  ADD CONSTRAINT "Expense_baseCents_safe_integer" CHECK ("baseCents" BETWEEN -9007199254740991 AND 9007199254740991),
  ADD CONSTRAINT "Expense_discountCents_safe_integer" CHECK ("discountCents" BETWEEN -9007199254740991 AND 9007199254740991),
  ADD CONSTRAINT "Expense_ivaCents_safe_integer" CHECK ("ivaCents" BETWEEN -9007199254740991 AND 9007199254740991),
  ADD CONSTRAINT "Expense_incCents_safe_integer" CHECK ("incCents" BETWEEN -9007199254740991 AND 9007199254740991),
  ADD CONSTRAINT "Expense_retefuenteCents_safe_integer" CHECK ("retefuenteCents" BETWEEN -9007199254740991 AND 9007199254740991),
  ADD CONSTRAINT "Expense_reteIvaCents_safe_integer" CHECK ("reteIvaCents" BETWEEN -9007199254740991 AND 9007199254740991),
  ADD CONSTRAINT "Expense_reteIcaCents_safe_integer" CHECK ("reteIcaCents" BETWEEN -9007199254740991 AND 9007199254740991),
  ADD CONSTRAINT "Expense_payableCents_safe_integer" CHECK ("payableCents" BETWEEN -9007199254740991 AND 9007199254740991),
  ADD CONSTRAINT "Expense_footerDiscountCents_safe_integer" CHECK ("footerDiscountCents" BETWEEN -9007199254740991 AND 9007199254740991),
  ADD CONSTRAINT "Expense_paidCents_safe_integer" CHECK ("paidCents" BETWEEN -9007199254740991 AND 9007199254740991);

ALTER TABLE "ExpenseLine"
  ALTER COLUMN "subtotalCents" TYPE BIGINT,
  ALTER COLUMN "discountCents" TYPE BIGINT,
  ALTER COLUMN "orderDiscountCents" TYPE BIGINT,
  ALTER COLUMN "baseCents" TYPE BIGINT,
  ALTER COLUMN "ivaCents" TYPE BIGINT,
  ALTER COLUMN "incCents" TYPE BIGINT,
  ALTER COLUMN "costCents" TYPE BIGINT,
  ADD CONSTRAINT "ExpenseLine_subtotalCents_safe_integer" CHECK ("subtotalCents" BETWEEN -9007199254740991 AND 9007199254740991),
  ADD CONSTRAINT "ExpenseLine_discountCents_safe_integer" CHECK ("discountCents" BETWEEN -9007199254740991 AND 9007199254740991),
  ADD CONSTRAINT "ExpenseLine_orderDiscountCents_safe_integer" CHECK ("orderDiscountCents" BETWEEN -9007199254740991 AND 9007199254740991),
  ADD CONSTRAINT "ExpenseLine_baseCents_safe_integer" CHECK ("baseCents" BETWEEN -9007199254740991 AND 9007199254740991),
  ADD CONSTRAINT "ExpenseLine_ivaCents_safe_integer" CHECK ("ivaCents" BETWEEN -9007199254740991 AND 9007199254740991),
  ADD CONSTRAINT "ExpenseLine_incCents_safe_integer" CHECK ("incCents" BETWEEN -9007199254740991 AND 9007199254740991),
  ADD CONSTRAINT "ExpenseLine_costCents_safe_integer" CHECK ("costCents" BETWEEN -9007199254740991 AND 9007199254740991);

ALTER TABLE "ExpenseRetention"
  ALTER COLUMN "baseCents" TYPE BIGINT,
  ALTER COLUMN "amountCents" TYPE BIGINT,
  ADD CONSTRAINT "ExpenseRetention_baseCents_safe_integer" CHECK ("baseCents" BETWEEN -9007199254740991 AND 9007199254740991),
  ADD CONSTRAINT "ExpenseRetention_amountCents_safe_integer" CHECK ("amountCents" BETWEEN -9007199254740991 AND 9007199254740991);

ALTER TABLE "ExpensePayment"
  ALTER COLUMN "amountCents" TYPE BIGINT,
  ADD CONSTRAINT "ExpensePayment_amountCents_safe_integer" CHECK ("amountCents" BETWEEN -9007199254740991 AND 9007199254740991);

ALTER TABLE "SupportDocument"
  ALTER COLUMN "subtotalCents" TYPE BIGINT,
  ALTER COLUMN "taxCents" TYPE BIGINT,
  ALTER COLUMN "withholdingCents" TYPE BIGINT,
  ALTER COLUMN "totalCents" TYPE BIGINT,
  ADD CONSTRAINT "SupportDocument_subtotalCents_safe_integer" CHECK ("subtotalCents" BETWEEN -9007199254740991 AND 9007199254740991),
  ADD CONSTRAINT "SupportDocument_taxCents_safe_integer" CHECK ("taxCents" BETWEEN -9007199254740991 AND 9007199254740991),
  ADD CONSTRAINT "SupportDocument_withholdingCents_safe_integer" CHECK ("withholdingCents" BETWEEN -9007199254740991 AND 9007199254740991),
  ADD CONSTRAINT "SupportDocument_totalCents_safe_integer" CHECK ("totalCents" BETWEEN -9007199254740991 AND 9007199254740991);

COMMIT;
