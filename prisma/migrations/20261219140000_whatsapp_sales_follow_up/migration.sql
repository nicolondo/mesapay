-- Venta proactiva de WhatsApp (apagada por defecto). Aditiva: columnas con
-- valores constantes y el disparador reemplazado en la misma transacción.
-- Un código anterior aún en marcha sólo programa soporte y no lee estos
-- campos; anclar también los chats de venta no le afecta.
BEGIN;
SET LOCAL lock_timeout='5s';

CREATE TYPE "WaFollowUpKind" AS ENUM ('sales_opening', 'sales_half_open', 'sales_no_reply', 'sales_close');

ALTER TABLE "WaAgentRun" ADD COLUMN "followUpKind" "WaFollowUpKind";

ALTER TABLE "WaAgentSettings"
  ADD COLUMN "salesFollowUpEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "salesRiskAcceptedAt" TIMESTAMP(3),
  ADD COLUMN "salesEnabledAt" TIMESTAMP(3),
  ADD COLUMN "salesOpening" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "salesHalfOpen" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "salesFollowUpDays" INTEGER[] DEFAULT ARRAY[2, 5, 12]::INTEGER[],
  ADD COLUMN "salesClose" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "salesCloseDay" INTEGER NOT NULL DEFAULT 30,
  ADD COLUMN "salesWindows" JSONB,
  ADD COLUMN "salesDailyCap" INTEGER NOT NULL DEFAULT 20,
  ADD COLUMN "salesSpacingMinMinutes" INTEGER NOT NULL DEFAULT 2,
  ADD COLUMN "salesSpacingMaxMinutes" INTEGER NOT NULL DEFAULT 6;

-- Misma función. Ahora también ancla la entrada en venta (o el cambio entre
-- soporte y venta), la reanudación y la identidad revisada en venta.
DROP TRIGGER wa_anchor_follow_up ON "WaChat";
CREATE TRIGGER wa_anchor_follow_up
  BEFORE UPDATE OF "agentMode", "agentState", "identityConflictAt" ON "WaChat"
  FOR EACH ROW WHEN (NEW."agentMode" IN ('support', 'sales') AND (
    OLD."agentMode" <> NEW."agentMode" OR
    (OLD."agentState" IN ('paused_human', 'escalated', 'opted_out') AND
     NEW."agentState" NOT IN ('paused_human', 'escalated', 'opted_out')) OR
    (OLD."identityConflictAt" IS NOT NULL AND NEW."identityConflictAt" IS NULL)
  )) EXECUTE FUNCTION wa_anchor_follow_up();

COMMIT;
