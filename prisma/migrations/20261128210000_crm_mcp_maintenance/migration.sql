ALTER TABLE "CrmMcpClient" ADD COLUMN "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "CrmMcpGrant" ADD COLUMN "locale" TEXT NOT NULL DEFAULT 'es';
CREATE INDEX "CrmMcpClient_createdAt_idx" ON "CrmMcpClient"("createdAt");
CREATE INDEX "CrmMcpGrant_expiresAt_idx" ON "CrmMcpGrant"("expiresAt");
CREATE INDEX "CrmMcpGrant_clientId_userId_idx" ON "CrmMcpGrant"("clientId","userId");
CREATE INDEX "CrmMcpCode_expiresAt_idx" ON "CrmMcpCode"("expiresAt");
