BEGIN;
SET LOCAL lock_timeout='5s';

-- Aditiva. AiModelEvent tiene pocas filas: el índice se crea dentro de la transacción.
ALTER TABLE "AiModelEvent" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'transition';
ALTER TABLE "AiModelEvent" ADD COLUMN "detail" TEXT;
ALTER TABLE "AiModelEvent" ADD COLUMN "dedupeKey" TEXT;
CREATE UNIQUE INDEX "AiModelEvent_dedupeKey_key" ON "AiModelEvent"("dedupeKey");
COMMIT;
