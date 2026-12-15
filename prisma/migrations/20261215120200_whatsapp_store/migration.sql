BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "WaConnectionStatus" AS ENUM ('disconnected', 'pairing', 'connecting', 'open', 'logged_out', 'error');

-- CreateEnum
CREATE TYPE "WaDesiredState" AS ENUM ('connected', 'disconnected');

-- CreateEnum
CREATE TYPE "WaConnectionError" AS ENUM ('logged_out', 'connection_replaced', 'wa_web_version_rejected', 'network_retry', 'auth_failed', 'logout_failed');

-- CreateEnum
CREATE TYPE "WaPauseReason" AS ENUM ('owner_phone', 'owner_panel', 'manual');

-- CreateEnum
CREATE TYPE "WaEscalationCode" AS ENUM ('asks_human', 'pricing', 'complaint', 'billing', 'unknown_answer', 'other');

-- CreateEnum
CREATE TYPE "WaOutboxError" AS ENUM ('offline', 'timeout', 'lease_lost', 'missing_ack', 'chat_or_socket_changed', 'state_changed', 'ack_timeout', 'send_interrupted', 'presence_failed');

-- CreateEnum
CREATE TYPE "WaCancelReason" AS ENUM ('owner_phone', 'owner_panel', 'human', 'excluded', 'merged_inactive', 'rejected', 'opted_out', 'superseded', 'manual');

-- CreateEnum
CREATE TYPE "WaChatKind" AS ENUM ('individual', 'group', 'broadcast', 'status', 'newsletter');

-- CreateEnum
CREATE TYPE "WaStorage" AS ENUM ('full', 'excluded');

-- CreateEnum
CREATE TYPE "WaAgentMode" AS ENUM ('off', 'sales', 'support');

-- CreateEnum
CREATE TYPE "WaAgentState" AS ENUM ('idle', 'pending', 'running', 'paused_human', 'escalated', 'opted_out');

-- CreateEnum
CREATE TYPE "WaAuthor" AS ENUM ('contact', 'agent', 'owner_phone', 'owner_panel', 'system');

-- CreateEnum
CREATE TYPE "WaMessageKind" AS ENUM ('text', 'image', 'video', 'audio', 'document', 'sticker', 'location', 'reaction', 'other');

-- CreateEnum
CREATE TYPE "WaMessageSource" AS ENUM ('live', 'history');

-- CreateEnum
CREATE TYPE "WaDeliveryStatus" AS ENUM ('sent', 'delivered', 'read', 'failed');

-- CreateEnum
CREATE TYPE "WaOutboxStatus" AS ENUM ('proposed', 'queued', 'sending', 'sent', 'failed', 'cancelled', 'uncertain');

-- CreateEnum
CREATE TYPE "WaRunTrigger" AS ENUM ('inbound', 'followup', 'manual');

-- CreateEnum
CREATE TYPE "WaRunOutcome" AS ENUM ('replied', 'escalated', 'no_reply', 'superseded', 'aborted_human', 'error', 'budget');

-- CreateTable
CREATE TABLE "WaConnection" (
    "id" TEXT NOT NULL DEFAULT 'platform',
    "status" "WaConnectionStatus" NOT NULL DEFAULT 'disconnected',
    "desiredState" "WaDesiredState" NOT NULL DEFAULT 'disconnected',
    "phoneE164" TEXT,
    "displayNameEnc" TEXT,
    "qrEnc" TEXT,
    "qrExpiresAt" TIMESTAMP(3),
    "ownerUserId" TEXT,
    "agentEnabled" BOOLEAN NOT NULL DEFAULT false,
    "leaseOwner" TEXT,
    "leaseEpoch" INTEGER NOT NULL DEFAULT 0,
    "leaseExpiresAt" TIMESTAMP(3),
    "lastHeartbeatAt" TIMESTAMP(3),
    "lastError" "WaConnectionError",
    "connectedAt" TIMESTAMP(3),
    "historyRequestedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaAuthKey" (
    "type" TEXT NOT NULL,
    "keyId" TEXT NOT NULL,
    "valueEnc" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaAuthKey_pkey" PRIMARY KEY ("type","keyId")
);

-- CreateTable
CREATE TABLE "WaChat" (
    "id" TEXT NOT NULL,
    "jid" TEXT NOT NULL,
    "lidJid" TEXT,
    "pnJid" TEXT,
    "phoneE164" TEXT,
    "kind" "WaChatKind" NOT NULL,
    "pushNameEnc" TEXT,
    "leadId" TEXT,
    "contactId" TEXT,
    "storage" "WaStorage" NOT NULL DEFAULT 'full',
    "agentMode" "WaAgentMode" NOT NULL DEFAULT 'off',
    "agentState" "WaAgentState" NOT NULL DEFAULT 'idle',
    "pendingSince" TIMESTAMP(3),
    "replyDueAt" TIMESTAMP(3),
    "pausedAt" TIMESTAMP(3),
    "pausedReason" "WaPauseReason",
    "escalatedAt" TIMESTAMP(3),
    "escalationCode" "WaEscalationCode",
    "escalationNoteEnc" TEXT,
    "lastInboundAt" TIMESTAMP(3),
    "lastAgentOutAt" TIMESTAMP(3),
    "lastHumanOutAt" TIMESTAMP(3),
    "nextFollowUpAt" TIMESTAMP(3),
    "followUpCount" INTEGER NOT NULL DEFAULT 0,
    "summaryEnc" TEXT,
    "summaryUpToMessageId" TEXT,
    "optedOutAt" TIMESTAMP(3),
    "lastMessageAt" TIMESTAMP(3),
    "lastMessagePreviewEnc" TEXT,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaChat_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaMessage" (
    "id" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "waMessageId" TEXT NOT NULL,
    "fromMe" BOOLEAN NOT NULL,
    "author" "WaAuthor" NOT NULL,
    "kind" "WaMessageKind" NOT NULL,
    "textEnc" TEXT,
    "mediaMime" TEXT,
    "quotedWaId" TEXT,
    "sentAt" TIMESTAMP(3) NOT NULL,
    "source" "WaMessageSource" NOT NULL,
    "status" "WaDeliveryStatus" NOT NULL DEFAULT 'sent',
    "outboxId" TEXT,
    "agentRunId" TEXT,

    CONSTRAINT "WaMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaOutbox" (
    "id" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "waMessageId" TEXT NOT NULL,
    "author" "WaAuthor" NOT NULL,
    "textEnc" TEXT,
    "status" "WaOutboxStatus" NOT NULL DEFAULT 'queued',
    "notBefore" TIMESTAMP(3) NOT NULL DEFAULT date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC'),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "leaseEpoch" INTEGER,
    "lastError" "WaOutboxError",
    "cancelReason" "WaCancelReason",
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "agentRunId" TEXT,

    CONSTRAINT "WaOutbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaAgentRun" (
    "id" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "trigger" "WaRunTrigger" NOT NULL,
    "mode" "WaAgentMode" NOT NULL,
    "chatVersionAtStart" INTEGER NOT NULL,
    "lastInboundMessageId" TEXT,
    "model" TEXT NOT NULL,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheReadTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheWriteTokens" INTEGER NOT NULL DEFAULT 0,
    "toolCallsEnc" TEXT,
    "outcome" "WaRunOutcome",
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "WaAgentRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaAgentSettings" (
    "id" TEXT NOT NULL DEFAULT 'platform',
    "approvedFactsEnc" TEXT,
    "approvedFactsVersion" INTEGER NOT NULL DEFAULT 0,
    "debounceSeconds" INTEGER NOT NULL DEFAULT 20,
    "maxDebounceSeconds" INTEGER NOT NULL DEFAULT 90,
    "pauseHoursAfterHuman" INTEGER,
    "businessHours" JSONB,
    "followUpDays" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "dailyBudgetRuns" INTEGER NOT NULL DEFAULT 0,
    "followUpNeedsApproval" BOOLEAN NOT NULL DEFAULT true,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaAgentSettings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WaChat_jid_key" ON "WaChat"("jid");

-- CreateIndex
CREATE UNIQUE INDEX "WaChat_lidJid_key" ON "WaChat"("lidJid");

-- CreateIndex
CREATE UNIQUE INDEX "WaChat_pnJid_key" ON "WaChat"("pnJid");

-- CreateIndex
CREATE INDEX "WaChat_agentState_replyDueAt_idx" ON "WaChat"("agentState", "replyDueAt");

-- CreateIndex
CREATE INDEX "WaChat_nextFollowUpAt_idx" ON "WaChat"("nextFollowUpAt");

-- CreateIndex
CREATE INDEX "WaChat_leadId_idx" ON "WaChat"("leadId");

-- CreateIndex
CREATE INDEX "WaChat_contactId_idx" ON "WaChat"("contactId");

-- CreateIndex
CREATE INDEX "WaChat_lastMessageAt_idx" ON "WaChat"("lastMessageAt");

-- CreateIndex
CREATE UNIQUE INDEX "WaMessage_outboxId_key" ON "WaMessage"("outboxId");

-- CreateIndex
CREATE INDEX "WaMessage_chatId_sentAt_id_idx" ON "WaMessage"("chatId", "sentAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "WaMessage_chatId_fromMe_waMessageId_key" ON "WaMessage"("chatId", "fromMe", "waMessageId");

-- CreateIndex
CREATE UNIQUE INDEX "WaOutbox_idempotencyKey_key" ON "WaOutbox"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "WaOutbox_waMessageId_key" ON "WaOutbox"("waMessageId");

-- CreateIndex
CREATE INDEX "WaOutbox_status_notBefore_idx" ON "WaOutbox"("status", "notBefore");

-- CreateIndex
CREATE INDEX "WaOutbox_chatId_idx" ON "WaOutbox"("chatId");

-- CreateIndex
CREATE INDEX "WaAgentRun_chatId_startedAt_idx" ON "WaAgentRun"("chatId", "startedAt");

-- CreateIndex
CREATE INDEX "WaAgentRun_startedAt_idx" ON "WaAgentRun"("startedAt");

-- AddForeignKey
ALTER TABLE "WaConnection" ADD CONSTRAINT "WaConnection_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaChat" ADD CONSTRAINT "WaChat_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "CrmLead"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaChat" ADD CONSTRAINT "WaChat_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "CrmContact"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaMessage" ADD CONSTRAINT "WaMessage_chatId_fkey" FOREIGN KEY ("chatId") REFERENCES "WaChat"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaMessage" ADD CONSTRAINT "WaMessage_outboxId_fkey" FOREIGN KEY ("outboxId") REFERENCES "WaOutbox"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaMessage" ADD CONSTRAINT "WaMessage_agentRunId_fkey" FOREIGN KEY ("agentRunId") REFERENCES "WaAgentRun"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaOutbox" ADD CONSTRAINT "WaOutbox_chatId_fkey" FOREIGN KEY ("chatId") REFERENCES "WaChat"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaOutbox" ADD CONSTRAINT "WaOutbox_agentRunId_fkey" FOREIGN KEY ("agentRunId") REFERENCES "WaAgentRun"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaAgentRun" ADD CONSTRAINT "WaAgentRun_chatId_fkey" FOREIGN KEY ("chatId") REFERENCES "WaChat"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "WaConnection" ADD CONSTRAINT "WaConnection_platform_check" CHECK ("id" = 'platform');
ALTER TABLE "WaAgentSettings" ADD CONSTRAINT "WaAgentSettings_platform_check" CHECK ("id" = 'platform');
ALTER TABLE "WaOutbox" ADD CONSTRAINT "WaOutbox_author_check" CHECK ("author" IN ('agent', 'owner_panel'));

COMMIT;
