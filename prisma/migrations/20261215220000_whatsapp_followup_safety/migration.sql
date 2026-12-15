BEGIN;
SET LOCAL lock_timeout = '5s';

-- Los hilos ya existentes también esperan un intervalo desde el despliegue.
-- CURRENT_TIMESTAMP es estable, de modo que el valor inicial no reescribe la tabla.
ALTER TABLE "WaChat" ADD COLUMN "followUpAnchorAt" TIMESTAMP(3) NOT NULL
  DEFAULT date_trunc('milliseconds', CURRENT_TIMESTAMP AT TIME ZONE 'UTC');
ALTER TABLE "WaAgentSettings"
  ADD COLUMN "followUpApiFailures" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "followUpBlockedAt" TIMESTAMP(3);

-- El panel cambia el modo con Prisma y con SQL masivo. También el worker
-- reanuda pausas. Registrar la transición en la misma fila para las tres vías.
CREATE FUNCTION wa_anchor_follow_up() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."followUpAnchorAt" := date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC');
  NEW."nextFollowUpAt" := NULL;
  RETURN NEW;
END;
$$;

CREATE TRIGGER wa_anchor_follow_up
  BEFORE UPDATE OF "agentMode", "agentState", "identityConflictAt" ON "WaChat"
  FOR EACH ROW WHEN (NEW."agentMode" = 'support' AND (
    OLD."agentMode" <> 'support' OR
    (OLD."agentState" IN ('paused_human', 'escalated', 'opted_out') AND
     NEW."agentState" NOT IN ('paused_human', 'escalated', 'opted_out')) OR
    (OLD."identityConflictAt" IS NOT NULL AND NEW."identityConflictAt" IS NULL)
  )) EXECUTE FUNCTION wa_anchor_follow_up();

COMMIT;
