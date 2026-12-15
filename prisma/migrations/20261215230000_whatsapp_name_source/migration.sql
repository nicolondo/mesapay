BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TYPE "WaNameSource" AS ENUM ('push', 'verified', 'saved');
ALTER TABLE "WaChat" ADD COLUMN "pushNameSource" "WaNameSource" NOT NULL DEFAULT 'push';

COMMIT;
