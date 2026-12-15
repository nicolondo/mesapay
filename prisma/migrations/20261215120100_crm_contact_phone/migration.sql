-- Mantener disponibles las escrituras del CRM durante el despliegue.
-- CreateIndex
CREATE INDEX CONCURRENTLY "CrmContact_phone_idx" ON "CrmContact"("phone");
