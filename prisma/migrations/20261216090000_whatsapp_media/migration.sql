BEGIN;
SET LOCAL lock_timeout = '5s';

-- Aditiva: una tabla nueva 1:1 con WaMessage. Borrar el mensaje (excluir el
-- chat, purgar el historial, fusionar duplicados) borra también su archivo.
CREATE TYPE "WaMediaStatus" AS ENUM ('pending', 'ready', 'failed');
CREATE TYPE "WaMediaError" AS ENUM ('expired', 'too_large', 'unsupported', 'download_failed');

CREATE TABLE "WaMedia" (
    "messageId" TEXT NOT NULL,
    "status" "WaMediaStatus" NOT NULL DEFAULT 'pending',
    "error" "WaMediaError",
    "mime" TEXT NOT NULL,
    "ptt" BOOLEAN NOT NULL DEFAULT false,
    "bytes" INTEGER,
    "durationSeconds" INTEGER,
    "refEnc" TEXT,
    "dataEnc" BYTEA,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "reuploaded" BOOLEAN NOT NULL DEFAULT false,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaMedia_pkey" PRIMARY KEY ("messageId")
);

CREATE INDEX "WaMedia_status_nextAttemptAt_idx" ON "WaMedia"("status", "nextAttemptAt");

-- La referencia a WaMessage toma SHARE ROW EXCLUSIVE sobre WaMessage un instante.
ALTER TABLE "WaMedia" ADD CONSTRAINT "WaMedia_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "WaMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
