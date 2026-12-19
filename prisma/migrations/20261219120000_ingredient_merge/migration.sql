BEGIN;
SET LOCAL lock_timeout='5s';
ALTER TABLE "Ingredient" ADD COLUMN "mergeHistory" JSONB NOT NULL DEFAULT '[]'::jsonb;
COMMIT;
