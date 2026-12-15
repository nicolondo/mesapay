BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TYPE "WaJudgeVerdict" AS ENUM ('permitir', 'bloquear');
CREATE TYPE "WaJudgeReason" AS ENUM (
  'precio', 'descuento_o_gratis', 'plazo_o_tiempo_de_respuesta', 'garantia',
  'dato_no_respaldado', 'acepta_condiciones_del_cliente', 'ninguno',
  'error', 'refusal', 'max_tokens', 'invalid_output'
);
ALTER TABLE "WaAgentRun"
  ADD COLUMN "judgeModel" TEXT,
  ADD COLUMN "judgeCalls" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "judgeVerdict" "WaJudgeVerdict",
  ADD COLUMN "judgeReason" "WaJudgeReason",
  ADD COLUMN "judgeInputTokens" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "judgeOutputTokens" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "judgeCacheReadTokens" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "judgeCacheWriteTokens" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "validationTrace" JSONB;
COMMIT;
