-- Resumen cifrado por chat de WhatsApp (apagado por defecto) y registro
-- de sus actualizaciones. Aditiva: sin reescritura de filas existentes.
BEGIN;
SET LOCAL lock_timeout='5s';

CREATE TYPE "WaSummaryOutcome" AS ENUM ('updated', 'failed', 'superseded');

ALTER TABLE "WaAgentSettings"
  ADD COLUMN "summariesEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "summaryDailyLimit" INTEGER NOT NULL DEFAULT 100,
  ADD COLUMN "summaryGeneration" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "WaSummaryRun" (
    "id" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "outcome" "WaSummaryOutcome",
    "messagesIn" INTEGER NOT NULL DEFAULT 0,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheReadTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheWriteTokens" INTEGER NOT NULL DEFAULT 0,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    CONSTRAINT "WaSummaryRun_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "WaSummaryRun_chatId_startedAt_idx" ON "WaSummaryRun"("chatId", "startedAt");
CREATE INDEX "WaSummaryRun_startedAt_idx" ON "WaSummaryRun"("startedAt");

ALTER TABLE "WaSummaryRun" ADD CONSTRAINT "WaSummaryRun_chatId_fkey"
  FOREIGN KEY ("chatId") REFERENCES "WaChat"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- La ÚNICA condición «resumible»: generar, guardar, conservar y mostrar un
-- resumen exigen que el chat la cumpla. src/lib/whatsapp/store/chats.ts la
-- invoca (summaryAllowedSql) en el reclamo, en cada envío físico, al guardar
-- y en el panel; los disparadores la aplican a cualquier escritura de WaChat.
CREATE FUNCTION wa_summary_allowed(kind text, storage text, opted timestamp, state text, mode text, conflict timestamp)
  RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT kind = 'individual' AND storage = 'full' AND opted IS NULL AND state <> 'opted_out'
     AND mode <> 'off' AND conflict IS NULL
$$;

-- Cualquier cambio que deje el chat fuera de la condición (agente apagado,
-- conflicto de identidad, baja, exclusión, fusión cuyo resultado no la
-- cumple) borra el resumen en la misma escritura.
CREATE FUNCTION wa_drop_unallowed_summary() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."summaryEnc" := NULL;
  NEW."summaryUpToMessageId" := NULL;
  RETURN NEW;
END;
$$;
CREATE TRIGGER wa_summary_allowed
  BEFORE UPDATE ON "WaChat"
  FOR EACH ROW WHEN ((NEW."summaryEnc" IS NOT NULL OR NEW."summaryUpToMessageId" IS NOT NULL) AND NOT wa_summary_allowed(
    NEW.kind::text, NEW.storage::text, NEW."optedOutAt", NEW."agentState"::text, NEW."agentMode"::text, NEW."identityConflictAt"))
  EXECUTE FUNCTION wa_drop_unallowed_summary();

-- Y los trabajos en curso de ese chat dejan de valer (filas hijas tras el
-- chat ya bloqueado, en orden de id).
CREATE FUNCTION wa_supersede_summary_runs() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE "WaSummaryRun" SET outcome = 'superseded', "finishedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
   WHERE id IN (SELECT id FROM "WaSummaryRun" WHERE "chatId" = NEW.id AND outcome IS NULL ORDER BY id FOR UPDATE);
  RETURN NULL;
END;
$$;
CREATE TRIGGER wa_summary_runs_allowed
  AFTER UPDATE ON "WaChat"
  FOR EACH ROW WHEN (wa_summary_allowed(OLD.kind::text, OLD.storage::text, OLD."optedOutAt", OLD."agentState"::text,
    OLD."agentMode"::text, OLD."identityConflictAt") AND NOT wa_summary_allowed(NEW.kind::text, NEW.storage::text,
    NEW."optedOutAt", NEW."agentState"::text, NEW."agentMode"::text, NEW."identityConflictAt"))
  EXECUTE FUNCTION wa_supersede_summary_runs();

COMMIT;
