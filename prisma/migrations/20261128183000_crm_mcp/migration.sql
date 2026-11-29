ALTER TABLE "PlatformConfig" ADD COLUMN "crmMcpSalesEnabled" BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE "CrmMcpClient" (
  "id" TEXT PRIMARY KEY, "name" TEXT NOT NULL, "redirectUris" TEXT[] NOT NULL
);
CREATE TABLE "CrmMcpGrant" (
  "id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "clientId" TEXT NOT NULL REFERENCES "CrmMcpClient"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "lastUsedAt" TIMESTAMP(3),
  "revokedAt" TIMESTAMP(3), "expiresAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "CrmMcpGrant_userId_revokedAt_idx" ON "CrmMcpGrant"("userId","revokedAt");
CREATE TABLE "CrmMcpCode" (
  "hash" TEXT PRIMARY KEY, "grantId" TEXT UNIQUE NOT NULL REFERENCES "CrmMcpGrant"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "redirectUri" TEXT NOT NULL, "challenge" TEXT NOT NULL, "expiresAt" TIMESTAMP(3) NOT NULL, "usedAt" TIMESTAMP(3)
);
CREATE TABLE "CrmMcpToken" (
  "accessHash" TEXT PRIMARY KEY, "refreshHash" TEXT NOT NULL UNIQUE, "accessExpiresAt" TIMESTAMP(3) NOT NULL,
  "rotatedAt" TIMESTAMP(3), "grantId" TEXT NOT NULL REFERENCES "CrmMcpGrant"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "CrmMcpToken_grantId_idx" ON "CrmMcpToken"("grantId");
