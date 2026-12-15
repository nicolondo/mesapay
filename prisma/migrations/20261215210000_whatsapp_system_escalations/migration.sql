BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TYPE "WaEscalationCode" ADD VALUE 'stale_inbound';
ALTER TYPE "WaEscalationCode" ADD VALUE 'failed_reply';
ALTER TYPE "WaEscalationCode" ADD VALUE 'reply_limit';
ALTER TYPE "WaEscalationCode" ADD VALUE 'invalid_response';
COMMIT;
