-- Tabla pequeña. Si hay un escritor bloqueando, abortar sin dejar índices
-- inválidos y permitir reintentar la migración tras marcar el rollback.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE INDEX "CrmContact_phone_idx" ON "CrmContact"("phone");
COMMIT;
