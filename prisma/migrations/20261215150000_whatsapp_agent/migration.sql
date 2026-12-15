BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TYPE "WaEffort" AS ENUM ('low', 'medium', 'high', 'xhigh', 'max');

ALTER TABLE "WaAgentSettings"
    ADD COLUMN "agentName" TEXT,
    ADD COLUMN "effort" "WaEffort" NOT NULL DEFAULT 'medium',
    ADD COLUMN "maxRunsPerHour" INTEGER NOT NULL DEFAULT 12,
    ADD COLUMN "maxRepliesPerWindow" INTEGER NOT NULL DEFAULT 5,
    ADD COLUMN "loopWindowMinutes" INTEGER NOT NULL DEFAULT 10;

ALTER TABLE "WaAgentRun"
    ADD COLUMN "fallbackUsed" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "servedModel" TEXT;

COMMIT;
