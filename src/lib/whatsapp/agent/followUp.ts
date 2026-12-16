import type { Prisma, WaChat, WaFollowUpKind, WaRunOutcome } from "@prisma/client";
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
  recordFollowUpResult, salesPace, silenceSince, validFollowUpDays,
} from "./followUpPolicy";
import { permanentApiError } from "./retry";
import type { JudgeClient } from "./judge";
import { conversation, factsOf, messageText } from "./prompt";
import { nextOpening, settings } from "./schedule";
import { summariesUsable, withSummary } from "./summary";
import {
  hasSalesTrigger, localDayStart, nextLocalDay, nextSalesWindow, salesActive, salesBlocked, salesDone, salesEligible, salesStep, salesWindows,
  SALES_SENDS_PER_CONTACT,
} from "./salesPolicy";
import { businessZone } from "./businessZone";
import { tryDecrypt } from "@/lib/crypto";
import { ownerText } from "../ownerText";
import { rateLimit } from "@/lib/rateLimit";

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
  if (job) return runJob(epoch, job, client, judge, signal);
  // La venta proactiva es un extra: ningún fallo suyo llega al bucle del
  // agente ni a las respuestas normales. Lo interrumpido lo recupera recoverRuns.
  try {
    const sales = await claimSales(epoch);
    return sales ? await runJob(epoch, sales, client, judge, signal) : false;
  } catch {
    console.error("wa:sales_follow_up_failed");
    return false;
  }
}

type Job = NonNullable<Awaited<ReturnType<typeof claimFollowUp>>> & { kind?: WaFollowUpKind };

async function runJob(epoch: number, job: Job, client: ClaudeClient, judge: JudgeClient, signal?: AbortSignal) {
  const { chat, run, config, now, kind } = job;
  const totals = usage();
  const ready = (c: WaChat) => kind ? salesEligible(c, config) : readyForFollowUp(c, config.followUpDays, now);
  const unchanged = (c: WaChat | null) => !!c && c.version === chat.version &&
    c.lastMessageAt?.getTime() === chat.lastMessageAt?.getTime() && ready(c);
  // Venta: antes de CADA envío físico al agente o al juez (dentro del
  // callback de withModel, incluido el reenvío por 404), la autorización
  // completa bajo candado y una unidad del cupo de envíos de venta. El
  // candado se suelta antes de la red. Un fallo aquí deja el turno sin enviar.
  const gate = kind ? async () => {
    if (signal?.aborted) throw new Error("WA_CANCELLED");
    const verdict = await storeTransaction(async tx => {
      if (!await salesAuthorized(tx, epoch, job)) return "STALE";
      const now = await databaseNow(tx);
      return await rateLimit("wa:sales-sends:" + job.owner, job.config.salesDailyCap * SALES_SENDS_PER_CONTACT, 86_400,
        { tx, now: new Date(+now - 5 * 3600_000) }) ? null : "QUOTA";
    });
    if (verdict) throw new Error("WA_SALES_" + verdict);
  } : undefined;
  const active = kind ? () => storeTransaction(async tx => !!await salesAuthorized(tx, epoch, job))
    .catch(() => false) : async () => {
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
      model: run.model, effort: config.effort, facts: factsOf(config), session: null, proactive: kind, gate,
      messages: conversation(context.thread, chat, config, now, silence, context.summary, kind), totals, active, signal });
    // Venta: uno o dos mensajes validados, en una sola propuesta.
    text = kind ? result.messages?.join("\n\n") : result.messages?.[0];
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
      !signal?.aborted && (kind ? salesEligible(current, latest) && !await salesBlocked(tx, current)
        : nextOpening(finishedAt, latest.businessHours) <= finishedAt) &&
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
    // Venta: siempre a «Propuestas»; no existe envío automático.
    const proposed = kind ? true : config.followUpNeedsApproval;
    await enqueue({ chatId: chat.id, author: "agent", agentRunId: run.id, text,
      idempotencyKey: "run:" + run.id + (proposed ? ":0" : ":0:auto"),
      status: proposed ? "proposed" : "queued", notBefore: firstReplyDue(finishedAt) }, tx);
    await tx.waChat.update({ where: { id: chat.id }, data: { nextFollowUpAt: null } });
  });
  return true;
}

type Tx = Prisma.TransactionClient;

/** Nota «lead frío» en el CRM: no hay una etapa equivalente en CrmStage. */
export async function recordSalesCold(tx: Tx, chat: Pick<WaChat, "id" | "leadId">, userId: string, now: Date) {
  if (!chat.leadId) return;
  await tx.crmActivity.create({ data: { leadId: chat.leadId, userId, type: "note", content: ownerText("salesCold"),
    meta: { chatId: chat.id, code: "sales_cold" }, createdAt: now } });
}

/**
 * Autorización de un contacto de venta, la misma antes de llamar al
 * proveedor y antes de encolar: arriendo, dueño, ajustes sin cambios (la
 * desactivación o cualquier cambio de calendario invalida), chat elegible y
 * sin cambios, sin exclusiones y la ejecución aún abierta.
 */
async function salesAuthorized(tx: Tx, epoch: number, job: Job) {
  if (!await lockActiveLease(tx, epoch)) return null;
  const state = await tx.waConnection.findUniqueOrThrow({ where: { id: "platform" } });
  if (!sessionOpen(state) || !state.agentEnabled || state.ownerUserId !== job.owner) return null;
  await tx.$queryRaw`SELECT id FROM "WaAgentSettings" WHERE id = 'platform' FOR SHARE`;
  const latest = await settings(tx);
  if (latest.updatedAt.getTime() !== job.config.updatedAt.getTime() || !salesActive(latest) || !await hasSalesTrigger(tx)) return null;
  const [chat] = await tx.$queryRaw<WaChat[]>`SELECT * FROM "WaChat" WHERE id = ${job.chat.id} FOR SHARE`;
  if (!chat || chat.version !== job.chat.version || chat.lastMessageAt?.getTime() !== job.chat.lastMessageAt?.getTime() ||
      !salesEligible(chat, latest) || await salesBlocked(tx, chat)) return null;
  if (!await tx.waAgentRun.findFirst({ where: { id: job.run.id, chatId: chat.id, outcome: null }, select: { id: true } })) return null;
  return chat;
}

async function claimSales(epoch: number): Promise<Job | undefined> {
  return storeTransaction(async tx => {
    // Orden canónico: arriendo, ajustes, aviso de seguimientos (876), WaChat, CRM.
    if (!await lockActiveLease(tx, epoch)) return;
    const state = await tx.waConnection.findUniqueOrThrow({ where: { id: "platform" } });
    if (!sessionOpen(state) || !state.agentEnabled || !state.ownerUserId) return;
    await tx.$queryRaw`SELECT id FROM "WaAgentSettings" WHERE id = 'platform' FOR SHARE`;
    await lockFollowUps(tx);
    const owner = state.ownerUserId;
    const now = await databaseNow(tx);
    const config = await settings(tx);
    if (!salesActive(config) || !await hasSalesTrigger(tx) || config.dailyBudgetRuns <= 0 || await followUpApiStatus(config, tx) !== "ok" ||
        await followUpBlockedUntil(tx, now, "generate", config.businessHours, "sales", salesPace(config))) return;
    const zone = businessZone(config.businessHours);
    const done = salesDone(config);
    // Un chat ocupado (baja, exclusión, fusión en curso) se salta.
    const chats = await tx.$queryRaw<WaChat[]>`
      SELECT c.* FROM "WaChat" c
      WHERE c."agentMode" = 'sales' AND c."agentState" = 'idle'
        AND c.kind = 'individual' AND c.storage = 'full' AND c."optedOutAt" IS NULL
        AND c."identityConflictAt" IS NULL AND c."lastInboundAt" IS NOT NULL AND c."lastMessageAt" IS NOT NULL
        AND c."followUpCount" < ${done} AND (c."nextFollowUpAt" IS NULL OR c."nextFollowUpAt" <= ${now})
        AND NOT EXISTS (SELECT 1 FROM "WaAgentRun" r WHERE r."chatId" = c.id AND r.outcome IS NULL)
        AND NOT EXISTS (SELECT 1 FROM "WaOutbox" o WHERE o."chatId" = c.id AND (
          o.status IN ('proposed','queued','sending') OR
          (o."cancelReason" = 'rejected' AND EXISTS (SELECT 1 FROM "WaAgentRun" r
            WHERE r.id = o."agentRunId" AND r.trigger = 'followup' AND r."startedAt" >= c."lastInboundAt"))))
        AND EXISTS (SELECT 1 FROM "WaMessage" m WHERE m."chatId" = c.id AND NOT m."fromMe"
          AND m.author = 'contact' AND m."revokedAt" IS NULL)
      ORDER BY c.id LIMIT 32 FOR UPDATE OF c SKIP LOCKED`;
    for (const chat of chats) {
      const last = await tx.waMessage.findFirst({
        where: { chatId: chat.id, revokedAt: null, kind: { notIn: ["reaction", "sticker"] } },
        orderBy: [{ sentAt: "desc" }, { id: "desc" }], select: { fromMe: true, sentAt: true, textEnc: true },
      });
      const question = !!last && last.fromMe && +last.sentAt >= +chat.lastInboundAt! && /[?？]/u.test(tryDecrypt(last.textEnc) ?? "");
      const step = salesStep(chat, config, question);
      if (!step) continue;
      if (+step.due > +now) {
        await tx.waChat.update({ where: { id: chat.id }, data: { nextFollowUpAt: step.due } });
        continue;
      }
      // Negativa o cliente existente: cerrar la racha hasta que vuelva a escribir.
      if (await salesBlocked(tx, chat)) {
        await tx.waChat.update({ where: { id: chat.id }, data: { followUpCount: done, nextFollowUpAt: null } });
        continue;
      }
      if (step.kind === "finish") {
        await recordSalesCold(tx, chat, owner, now);
        await tx.waChat.update({ where: { id: chat.id }, data: { followUpCount: done, nextFollowUpAt: null } });
        continue;
      }
      // Nunca dos veces el mismo día hábil: ni tras otro mensaje nuestro ni tras otro contacto programado.
      const today = localDayStart(now, zone);
      if ([chat.lastAgentOutAt, chat.lastHumanOutAt].some(d => d && +d >= +today) ||
          await tx.waAgentRun.findFirst({ where: { chatId: chat.id, trigger: "followup", startedAt: { gte: today } }, select: { id: true } })) {
        await tx.waChat.update({ where: { id: chat.id }, data: { nextFollowUpAt: nextLocalDay(now, zone) } });
        continue;
      }
      const window = nextSalesWindow(now, salesWindows(config.salesWindows), zone);
      if (+window > +now) {
        await tx.waChat.update({ where: { id: chat.id }, data: { nextFollowUpAt: window } });
        continue;
      }
      const a = await agentAvailability(chat.id, tx);
      if (!a.sessionOpen || !a.agentEnabled || !a.ownerReady || a.dailyBudget !== "ok") return;
      if (a.hourly.blocked || a.loop.blocked) {
        const until = Math.max(+(a.hourly.blockedUntil ?? now), +(a.loop.blockedUntil ?? now), +now + 60_000);
        await tx.waChat.update({ where: { id: chat.id }, data: { nextFollowUpAt: new Date(until) } });
        continue;
      }
      const inbound = await tx.waMessage.findFirst({
        where: { chatId: chat.id, author: "contact", fromMe: false, revokedAt: null },
        orderBy: [{ sentAt: "desc" }, { id: "desc" }], select: { id: true },
      });
      if (!inbound || !await dailyQuota(tx, now, owner, config.dailyBudgetRuns).reserve()) return;
      // Reservar antes de salir a la red: si falla, se reintenta otro día.
      await tx.waChat.update({ where: { id: chat.id }, data: { nextFollowUpAt: nextLocalDay(now, zone) } });
      const run = await tx.waAgentRun.create({ data: {
        chatId: chat.id, chatVersionAtStart: chat.version, trigger: "followup", mode: "sales", followUpKind: step.kind,
        lastInboundMessageId: inbound.id, model: modelName(), startedAt: now,
      } });
      const since = new Date(Math.max(+chat.followUpAnchorAt, +chat.lastInboundAt!, +(config.salesEnabledAt ?? 0)));
      return { chat, run, config, now, since, owner, kind: step.kind };
    }
  });
}
