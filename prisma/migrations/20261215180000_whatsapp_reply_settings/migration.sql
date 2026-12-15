BEGIN;
SET LOCAL lock_timeout = '5s';
-- Conservar el presupuesto elegido en toda configuración ya existente.
ALTER TABLE "WaAgentSettings"
  ADD COLUMN "markReadOnReply" BOOLEAN NOT NULL DEFAULT true,
  ALTER COLUMN "dailyBudgetRuns" SET DEFAULT 300;
COMMIT;
