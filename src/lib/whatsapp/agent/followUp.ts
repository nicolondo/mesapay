import type { WaChat, WaRunOutcome } from "@prisma/client";
import { db } from "@/lib/db";
import { databaseNow } from "../store/clock";
import { activeConnection, lockActiveLease, sessionOpen } from "../store/connection";
import { lockFollowUps } from "../store/locks";
import { enqueue, firstReplyDue } from "../store/outbox";
import { readPreviousReplies, readThread } from "../store/messages";
import { storeTransaction } from "../store/retry";
import { agentAvailability, dailyQuota } from "./availability";
import { modelName, respond, usage, type ClaudeClient } from "./client";
import {
  followUpApiStatus, followUpBlockedUntil, followUpDue, lockFollowUpSettings, readyForFollowUp,
  recordFollowUpResult, silenceSince, validFollowUpDays,
} from "./followUpPolicy";
import { permanentApiError } from "./retry";
import type { JudgeClient } from "./judge";
import { conversation, factsOf, messageText } from "./prompt";
import { nextOpening, settings } from "./schedule";
import { providerGate } from "./providerGate";
import { summariesUsable, withSummary } from "./summary";

async function claimFollowUp(epoch: number) {
  return storeTransaction(async tx => {
    if (!await lockActiveLease(tx, epoch)) return;
    const state = await tx.waConnection.findUniqueOrThrow({ where: { id: "platform" } });
    if (!sessionOpen(state) || !state.agentEnabled || !state.ownerUserId) return;
    await lockFollowUps(tx);
    const now = await databaseNow(tx);
    const config = await settings(tx);
    const days = config.followUpDays;
    if (!days.length || !validFollowUpDays(days) || config.dailyBudgetRuns <= 0 ||
        nextOpening(now, config.businessHours) > now || await followUpApiStatus(config, tx) !== "ok" ||
        await followUpBlockedUntil(tx, now, "generate", config.businessHours)) return;

    // También inicializa hilos anteriores a la activación. Los rechazados
    // por el dueño quedan cerrados hasta otro entrante del cliente.
    const chats = await tx.$queryRaw<WaChat[]>`
      SELECT c.* FROM "WaChat" c
      WHERE c."agentMode" = 'support' AND c."agentState" = 'idle'
        AND c.kind = 'individual' AND c.storage = 'full' AND c."optedOutAt" IS NULL
        AND c."identityConflictAt" IS NULL AND c."lastInboundAt" IS NOT NULL AND c."lastMessageAt" IS NOT NULL
        AND c."followUpCount" < ${days.length} AND (c."nextFollowUpAt" IS NULL OR c."nextFollowUpAt" <= ${now})
        AND NOT EXISTS (SELECT 1 FROM "WaAgentRun" r WHERE r."chatId" = c.id AND r.outcome IS NULL)
        AND NOT EXISTS (SELECT 1 FROM "WaOutbox" o WHERE o."chatId" = c.id AND (
          o.status IN ('proposed','queued','sending') OR
          (o."cancelReason" = 'rejected' AND EXISTS (SELECT 1 FROM "WaAgentRun" r
            WHERE r.id = o."agentRunId" AND r.trigger = 'followup' AND r."startedAt" >= c."lastInboundAt"))))
        AND EXISTS (SELECT 1 FROM "WaMessage" m WHERE m."chatId" = c.id AND NOT m."fromMe"
          AND m.author = 'contact' AND m."revokedAt" IS NULL)
      ORDER BY c.id LIMIT 32 FOR UPDATE OF c`;
    for (const chat of chats) {
      const since = silenceSince(chat, chat.lastMessageAt!);
      const due = followUpDue(since, chat.followUpCount, days);
      if (!due) continue;
      if (due > now) {
        await tx.waChat.update({ where: { id: chat.id }, data: { nextFollowUpAt: due } });
        continue;
      }
      const a = await agentAvailability(chat.id, tx);
      if (!a.sessionOpen || !a.agentEnabled || !a.ownerReady || a.dailyBudget !== "ok" || a.outsideHoursUntil) return;
      if (a.hourly.blocked || a.loop.blocked) {
        const until = Math.max(+(a.hourly.blockedUntil ?? now), +(a.loop.blockedUntil ?? now), +now + 60_000);
        await tx.waChat.update({ where: { id: chat.id }, data: { nextFollowUpAt: new Date(until) } });
        continue;
      }
      const inbound = await tx.waMessage.findFirst({
        where: { chatId: chat.id, author: "contact", fromMe: false, revokedAt: null },
        orderBy: [{ sentAt: "desc" }, { id: "desc" }], select: { id: true },
      });
      if (!inbound || !await dailyQuota(tx, now, state.ownerUserId, config.dailyBudgetRuns).reserve()) return;
      // Reservar antes de salir a la red. Si el proceso muere o la respuesta
      // no sirve, se espera otro intervalo completo sin gastar un envío.
      await tx.waChat.update({ where: { id: chat.id }, data: {
        nextFollowUpAt: followUpDue(now, chat.followUpCount, days),
      } });
      const run = await tx.waAgentRun.create({ data: {
        chatId: chat.id, chatVersionAtStart: chat.version, trigger: "followup", mode: "support",
        lastInboundMessageId: inbound.id, model: modelName(), startedAt: now,
      } });
      return { chat, run, config, now, since, owner: state.ownerUserId };
    }
  });
}

export async function runFollowUp(epoch: number, client: ClaudeClient, judge: JudgeClient, signal?: AbortSignal) {
  const job = await claimFollowUp(epoch);
  if (!job) return false;
  const { chat, run, config, now } = job;
  const totals = usage();
  const unchanged = (c: WaChat | null) => !!c && c.version === chat.version &&
    c.lastMessageAt?.getTime() === chat.lastMessageAt?.getTime() && readyForFollowUp(c, config.followUpDays, now);
  const active = async () => {
    const state = await activeConnection(epoch);
    return !!state && sessionOpen(state) && state.agentEnabled && state.ownerUserId === job.owner &&
      unchanged(await db.waChat.findUnique({ where: { id: chat.id } }));
  };
  let text: string | undefined;
  let failed = false;
  let permanentFailure = false;
  try {
    const [thread, previous] = await Promise.all([readThread(chat.id, 60), readPreviousReplies(chat.id)]);
    if (!thread.some(m => m.id === run.lastInboundMessageId)) {
      thread.unshift(...await readThread(chat.id, 1, undefined, run.lastInboundMessageId!));
    }
    const customer = thread.filter(m => !m.fromMe && m.author === "contact" && !m.revokedAt).slice(-5).map(messageText);
    const silence = Math.floor((+now - +job.since) / 86_400_000);
    const context = withSummary(chat, thread, await summariesUsable(config.summariesEnabled));
    const result = await respond({ client, judge, customer, previous: previous.map(messageText),
      gate: providerGate(epoch, job.owner, chat, run.id, unchanged, context.summary ? config.summaryGeneration : undefined),
      model: run.model, effort: config.effort, facts: factsOf(config), session: null,
      messages: conversation(context.thread, chat, config, now, silence, context.summary), totals, active, signal });
    text = result.messages?.[0];
  } catch (error) {
    failed = true;
    permanentFailure = permanentApiError(error);
  }

  await storeTransaction(async tx => {
    if (!await lockActiveLease(tx, epoch)) return;
    const state = await tx.waConnection.findUniqueOrThrow({ where: { id: "platform" } });
    await lockFollowUpSettings(tx);
    const [current] = await tx.$queryRaw<WaChat[]>`SELECT * FROM "WaChat" WHERE id = ${chat.id} FOR UPDATE`;
    const finishedAt = await databaseNow(tx);
    const latest = await settings(tx);
    const valid = unchanged(current) && sessionOpen(state) && state.agentEnabled && state.ownerUserId === job.owner &&
      !signal?.aborted && nextOpening(finishedAt, latest.businessHours) <= finishedAt &&
      latest.updatedAt.getTime() === config.updatedAt.getTime() &&
      await tx.user.findUnique({ where: { id: job.owner, role: "platform_admin" }, select: { id: true } }) &&
      await tx.waMessage.findUnique({ where: { id: run.lastInboundMessageId!, chatId: chat.id, revokedAt: null }, select: { id: true } });
    const outcome: WaRunOutcome = !valid ? "superseded" : failed ? "error" : text ? "replied" : "no_reply";
    const won = await tx.waAgentRun.updateMany({ where: { id: run.id, chatId: chat.id, outcome: null },
      data: { ...totals, outcome, finishedAt } });
    if (!won.count || outcome === "superseded") return;
    // Una denegación del juez es una respuesta válida. Un fallo de
    // transporte del agente o del juez conserva los 4xx anteriores.
    if (permanentFailure || outcome === "replied" || (outcome === "no_reply" && totals.judgeReason !== "error"))
      await recordFollowUpResult(tx, latest, permanentFailure, finishedAt);
    if (outcome !== "replied" || !text) return;
    const proposed = config.followUpNeedsApproval;
    await enqueue({ chatId: chat.id, author: "agent", agentRunId: run.id, text,
      idempotencyKey: "run:" + run.id + (proposed ? ":0" : ":0:auto"),
      status: proposed ? "proposed" : "queued", notBefore: firstReplyDue(finishedAt) }, tx);
    await tx.waChat.update({ where: { id: chat.id }, data: { nextFollowUpAt: null } });
  });
  return true;
}
