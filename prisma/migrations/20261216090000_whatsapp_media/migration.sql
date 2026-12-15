BEGIN;
SET LOCAL lock_timeout = '5s';

-- Aditiva: una tabla nueva 1:1 con WaMessage. Borrar el mensaje (excluir el
-- chat, purgar el historial, fusionar duplicados) borra también su archivo.
CREATE TYPE "WaMediaStatus" AS ENUM ('pending', 'on_demand', 'ready', 'failed');
CREATE TYPE "WaMediaError" AS ENUM ('expired', 'too_large', 'unsupported', 'download_failed', 'retry_later', 'unlinked');

CREATE TABLE "WaMedia" (
    "messageId" TEXT NOT NULL,
    "status" "WaMediaStatus" NOT NULL DEFAULT 'pending',
    "error" "WaMediaError",
    "mime" TEXT NOT NULL,
    "ptt" BOOLEAN NOT NULL DEFAULT false,
    "bytes" INTEGER,
    "durationSeconds" INTEGER,
    "lane" INTEGER NOT NULL DEFAULT 2,
    "sentAt" TIMESTAMP(3) NOT NULL,
    "refEnc" TEXT,
    "dataEnc" BYTEA,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "reuploadedAt" TIMESTAMP(3),
    "requestedAt" TIMESTAMP(3),
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaMedia_pkey" PRIMARY KEY ("messageId")
);

CREATE INDEX "WaMedia_status_lane_sentAt_idx" ON "WaMedia"("status", "lane", "sentAt");
CREATE INDEX "WaMedia_reuploadedAt_idx" ON "WaMedia"("reuploadedAt");

-- La referencia a WaMessage toma SHARE ROW EXCLUSIVE sobre WaMessage un instante.
ALTER TABLE "WaMedia" ADD CONSTRAINT "WaMedia_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "WaMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
