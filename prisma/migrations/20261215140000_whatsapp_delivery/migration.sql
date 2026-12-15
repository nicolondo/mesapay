BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TYPE "WaConnectionError" ADD VALUE 'auth_error';
ALTER TYPE "WaConnectionError" ADD VALUE 'worker_failed';
ALTER TYPE "WaConnectionError" ADD VALUE 'forbidden';
ALTER TYPE "WaConnectionError" ADD VALUE 'multidevice_mismatch';
ALTER TYPE "WaConnectionError" ADD VALUE 'pairing_expired';
ALTER TYPE "WaOutboxError" ADD VALUE 'server_463';
ALTER TYPE "WaOutboxError" ADD VALUE 'server_479';
ALTER TABLE "WaOutbox" ADD COLUMN "socketWriteAt" TIMESTAMP(3);
-- No atribuir a un envío antiguo la certeza de que nunca se intentó.
UPDATE "WaOutbox" SET "socketWriteAt" = "createdAt" WHERE status IN ('sending', 'sent', 'uncertain');
COMMIT;
