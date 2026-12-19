import { storeTransaction } from "../store/retry";
import { lockChatIds, lockCrmPhones } from "../store/locks";
import { Prisma, type WaChat, type WaRunOutcome } from "@prisma/client";
import { db } from "@/lib/db";
import { encrypt } from "@/lib/crypto";
import { sendPushToUser, type PushPayload } from "@/lib/push";
import { ensureLeadForChat } from "../crm";
import { ownerText } from "../ownerText";
import { cancelForOptOut, dropSummaries, lockChat } from "../store/chats";
import { databaseNow } from "../store/clock";
import { activeConnection, lockActiveLease, sessionCanResume, sessionOpen } from "../store/connection";
import { readPreviousReplies, readThread } from "../store/messages";
import { runFollowUp } from "./followUp";
import { enqueue, firstReplyDue } from "../store/outbox";
import { chatLimits, dailyQuota } from "./availability";
import { type ClaudeClient, modelName, respond, usage } from "./client";
import type { JudgeClient } from "./judge";
import { conversation, factsOf, messageText } from "./prompt";
import { nextOpening, replyAfterGrouping, settings } from "./schedule";
import { providerGate } from "./providerGate";
import { summariesUsable, withSummary } from "./summary";
import { salesActive } from "./salesPolicy";
import { loadScope, ToolSession, type Escalation } from "./tools";

type Tx = Prisma.TransactionClient;
type Notify = (userId: string, payload: PushPayload) => Promise<unknown>;
const idle = { agentState: "idle", pendingSince: null, replyDueAt: null } as const;
const version = { increment: 1 };
const hour = 3600000;
const maxOverdueMs = 12 * hour;

async function connection(tx: Tx, epoch: number) {
  if (!await lockActiveLease(tx, epoch)) throw new Error("WA_LEASE_LOST");
  return tx.waConnection.findUniqueOrThrow({ where: { id: "platform" } });
}

type Target = { chat: { id: string }; link: { leadId: string; userId: string } };
const backoff = [10_000, 30_000];

async function alertOwner(notify: Notify, userId: string, kind: "escalation" | "budget" = "escalation") {
  await notify(userId, { title: "MESAPAY", body: ownerText(kind), url: "/admin/whatsapp", tag: kind === "budget" ? "whatsapp-budget" : "whatsapp" })
    .catch(() => console.error("wa:push_failed"));
}

function previousErrors(tx: Tx, chatId: string, lastInboundMessageId: string) {
  return tx.waAgentRun.count({
    where: { chatId, lastInboundMessageId, trigger: "inbound", outcome: "error" },
  });
}

// Los reintentos breves de transporte ocurren dentro de la petición. El
// límite de ejecuciones por turno, en cambio, sobrevive a cambios de época.
async function retryTurn(tx: Tx, target: Target, now: Date, hours: Prisma.JsonValue,
  failures: number): Promise<"error" | "escalated"> {
  const wait = backoff[failures];
  if (wait === undefined) {
    await escalate(tx, target, "failed_reply", now);
    return "escalated";
  }
  await tx.waChat.update({ where: { id: target.chat.id }, data: {
    agentState: "pending", replyDueAt: nextOpening(new Date(+now + wait), hours), version,
  } });
  return "error";
}

// Una ejecución interrumpida no confirmó efectos. Contabilizar también
// este intento al abrir el primer socket del nuevo titular.
export async function recoverRuns(epoch: number, notify: Notify = sendPushToUser, staleOnly = false) {
  const owner = await storeTransaction(async tx => {
    const state = await connection(tx, epoch);
    if (!sessionOpen(state)) return null;
    const now = await databaseNow(tx);
    // Siete peticiones al agente de hasta 90 s y dos al juez de hasta
    // 30 s, con dos reintentos de transporte y sus esperas por petición.
    const cutoff = new Date(+now - 45 * 60000);
    // Reservar juntos los chats de ejecuciones interrumpidas y los huérfanos.
    // Dos barridos ordenados por separado aún pueden invertir dos ids.
    const ids = await lockChatIds(tx, Prisma.sql`
      (c."agentState" = 'running' AND NOT EXISTS (
        SELECT 1 FROM "WaAgentRun" r WHERE r."chatId" = c.id AND r.outcome IS NULL
      )) OR EXISTS (
        SELECT 1 FROM "WaAgentRun" r WHERE r."chatId" = c.id AND r.outcome IS NULL
          AND r.trigger IN ('inbound', 'followup') ${staleOnly ? Prisma.sql`AND r."startedAt" <= ${cutoff}` : Prisma.empty}
      )`);
    if (!ids.length) return null;
    // El seguimiento ya reservó el intervalo siguiente antes de llamar
    // al modelo. Al recuperar no convertirlo en una respuesta al cliente.
    await tx.waAgentRun.updateMany({ where: { chatId: { in: ids }, outcome: null, trigger: "followup",
      startedAt: staleOnly ? { lte: cutoff } : undefined }, data: { outcome: "error", finishedAt: now } });
    const interrupted = await tx.waAgentRun.findMany({ where: { chatId: { in: ids }, outcome: null, trigger: "inbound",
      startedAt: staleOnly ? { lte: cutoff } : undefined },
      orderBy: [{ chatId: "asc" }, { id: "asc" }],
      select: { id: true, chatId: true, lastInboundMessageId: true, mode: true } });
    let alert = false;
    for (const run of interrupted) {
      const chat = await lockChat(tx, run.chatId);
      let outcome: WaRunOutcome = "error";
      // Un entrante nuevo ya tiene su plazo. Una pausa, baja o exclusión
      // posterior tampoco se revierte al recuperar el turno viejo.
      if (chat.agentState === "running" && state.agentEnabled && state.ownerUserId &&
          chat.agentMode === run.mode && !chat.identityConflictAt &&
          !chat.optedOutAt && chat.storage === "full" && run.lastInboundMessageId && chat.leadId &&
          chat.contactId && chat.phoneE164 &&
          await tx.user.findUnique({ where: { id: state.ownerUserId, role: "platform_admin" }, select: { id: true } }) &&
          await loadScope(tx, chat.leadId, chat.contactId, chat.phoneE164)) {
        const failures = await previousErrors(tx, chat.id, run.lastInboundMessageId);
        outcome = await retryTurn(tx, { chat, link: { leadId: chat.leadId, userId: state.ownerUserId } },
          now, (await settings(tx)).businessHours, failures);
        alert ||= outcome === "escalated";
      }
      await tx.waAgentRun.updateMany({ where: { id: run.id, outcome: null }, data: { outcome, finishedAt: now } });
    }
    // Si quedó un running sin su fila de ejecución, recuperar también el
    // trabajo pendiente. Una ejecución vigente excluye al chat del barrido.
    await tx.waChat.updateMany({ where: { id: { in: ids }, agentState: "running", runs: { none: { outcome: null } } },
      data: { agentState: "pending", replyDueAt: now, version } });
    return alert ? state.ownerUserId : null;
  });
  if (owner) await alertOwner(notify, owner);
}

async function claim(epoch: number) {
  return storeTransaction(async tx => {
    const state = await connection(tx, epoch);
    if (!state.agentEnabled || !state.ownerUserId || !sessionOpen(state)) return;
    const now = await databaseNow(tx);
    const config = await settings(tx);
    const pause = config.pauseHoursAfterHuman ?? 0;
    const candidate = await tx.waChat.findFirst({
      where: { agentState: "pending", agentMode: { not: "off" }, replyDueAt: { lte: now }, optedOutAt: null,
        identityConflictAt: null, phoneE164: { not: null }, storage: "full", kind: "individual",
        runs: { none: { outcome: null } } },
      orderBy: [{ replyDueAt: "asc" }, { id: "asc" }],
    });
    if (candidate) await lockCrmPhones(tx, [candidate.id]);
    if (pause > 0) {
      // El candidato puede tener un id menor que las pausas que vencen.
      const cutoff = new Date(+now - pause * hour);
      const ids = await lockChatIds(tx, Prisma.sql`c.id = ${candidate?.id ?? null} OR (
        c."agentState" = 'paused_human' AND c."pausedReason" IN ('owner_panel', 'owner_phone')
        AND c."optedOutAt" IS NULL AND c."pausedAt" <= ${cutoff}
      )`);
      if (ids.length) await tx.waChat.updateMany({
        where: { id: { in: ids }, agentState: "paused_human", pausedReason: { in: ["owner_panel", "owner_phone"] },
          optedOutAt: null, pausedAt: { lte: cutoff } },
        data: { ...idle, pausedAt: null, pausedReason: null, version },
      });
    }
    if (!candidate) return (config.followUpDays.length || salesActive(config)) && !config.followUpBlockedAt ? "followup" as const : undefined;
    const where = { id: candidate.id, version: candidate.version, agentState: "pending" as const };
    const next = nextOpening(now, config.businessHours);
    if (+next > +now) {
      await tx.waChat.updateMany({ where, data: { replyDueAt: next } });
      return;
    }
    const won = await tx.waChat.updateMany({ where, data: { agentState: "running", version } });
    if (!won.count) return;
    const link = await ensureLeadForChat(candidate.id, tx);
    const chat = await lockChat(tx, candidate.id);
    const scope = link && chat.phoneE164 && await loadScope(tx, link.leadId, link.contactId, chat.phoneE164);
    if (!scope || !link) {
      await tx.waChat.update({ where: { id: chat.id }, data: { ...idle, version } });
      return;
    }
    // Sólo cuentan los entrantes del turno activo. Si se retira el último,
    // no recuperar una consulta anterior a la activación del agente.
    const inbound = { chatId: chat.id, fromMe: false, author: "contact", source: "live", revokedAt: null,
      sentAt: { gte: chat.pendingSince ?? undefined }, kind: { notIn: ["reaction", "sticker"] },
    } satisfies Prisma.WaMessageWhereInput;
    const last = await tx.waMessage.findFirst({
      where: inbound, orderBy: [{ sentAt: "desc" }, { id: "desc" }], select: { id: true, sentAt: true },
    });
    if (!last) {
      await tx.waChat.update({ where: { id: chat.id }, data: { ...idle, version } });
      return;
    }
    // El primer pendiente pudo ser revocado o quedar respondido mientras
    // llegaban más mensajes. No limitar la búsqueda a la ventana del modelo.
    const answeredAt = Math.max(+(chat.lastHumanOutAt ?? 0), +(chat.lastAgentOutAt ?? 0));
    const first = chat.pendingSince && chat.pendingSince < last.sentAt
      ? await tx.waMessage.findFirst({
        where: { ...inbound, sentAt: { ...inbound.sentAt, gt: new Date(answeredAt) } },
        orderBy: { sentAt: "asc" }, select: { sentAt: true },
      }) : null;
    const oldest = first?.sentAt ?? last.sentAt;
    // El primer mensaje fija el plazo tras la agrupación y la apertura.
    // Un reintento o un entrante posterior puede mover replyDueAt, no este límite.
    const expiresAt = +replyAfterGrouping(oldest, oldest, config) + maxOverdueMs;
    const stale = +now > expiresAt;
    const failures = await previousErrors(tx, chat.id, last.id);
    if (!stale && config.dailyBudgetRuns <= 0 && !failures) {
      await tx.waChat.update({ where: { id: chat.id }, data: { ...idle, version } });
      return;
    }
    const limits = await chatLimits(tx, chat.id, now, config);
    const handoff = stale || limits.loop.blocked;
    const daily = dailyQuota(tx, now, link.userId, config.dailyBudgetRuns);
    const blocked = !handoff && (failures > backoff.length || config.dailyBudgetRuns <= 0 || limits.hourly.blocked);
    const exhausted = !blocked && !handoff && !await daily.reserve();
    const budget = blocked || exhausted;
    const warn = exhausted && await daily.notice();
    const run = await tx.waAgentRun.create({ data: {
      chatId: chat.id, chatVersionAtStart: chat.version, mode: chat.agentMode, trigger: "inbound",
      lastInboundMessageId: last.id, startedAt: now, model: modelName(),
      ...(budget ? { outcome: "budget", finishedAt: now } : {}),
    } });
    // Completar aquí el turno sin API. Ni una caída antes de notificar al
    // dueño puede convertir un límite de gasto en un error reintentable.
    if (budget) await tx.waChat.update({ where: { id: chat.id }, data: { ...idle, version } });
    return { link, config, scope, handoff, expiresAt, budget, warn, chat, run, now, failures };
  });
}

type Job = Exclude<Awaited<ReturnType<typeof claim>>, undefined | "followup">;
function allowed(c: WaChat, job: Job) {
  return !c.identityConflictAt && !c.optedOutAt && c.storage === "full" && c.agentMode === job.run.mode &&
    ["pending", "running"].includes(c.agentState) && c.leadId === job.link.leadId &&
    c.contactId === job.link.contactId && c.phoneE164 === job.chat.phoneE164;
}

// Sólo la herramienta del modelo aporta una nota. El panel traduce los
// motivos automáticos por código, con independencia del idioma del proceso.
type EscalationReason = Escalation | "stale_inbound" | "failed_reply" | "reply_limit" | "invalid_response" | "pricing";

async function escalate(tx: Tx, job: Target, reason: EscalationReason, now: Date, optedOut = false) {
  const { leadId, userId } = job.link;
  const code = typeof reason === "string" ? reason : reason.codigo;
  await tx.waChat.update({ where: { id: job.chat.id }, data: {
    ...idle, agentState: "escalated", escalationCode: code,
    escalationNoteEnc: typeof reason === "string" ? null : encrypt(reason.nota),
    escalatedAt: now, nextFollowUpAt: null, version,
  } });
  // El detalle cifrado sólo está disponible al dueño en el buzón.
  await tx.crmActivity.create({ data: { leadId, userId, type: "note", content: ownerText("escalation"),
    meta: { chatId: job.chat.id, code }, createdAt: now } });
  await tx.crmLead.update({ where: { id: leadId }, data: { nextActionAt: now, lastActivityAt: now } });
  if (optedOut) await cancelForOptOut(tx, job.chat.id);
  else await tx.waOutbox.updateMany({ where: { chatId: job.chat.id, author: "agent", status: { in: ["queued", "proposed"] } },
    data: { status: "cancelled", cancelReason: "superseded" } });
}

async function queueReply(tx: Tx, job: Job, messages: string[], now: Date) {
  let due = +firstReplyDue(now);
  for (const [n, text] of messages.entries()) {
    // El transporte añade el tiempo de tecleo visible de cada mensaje.
    const row = await enqueue({ chatId: job.chat.id, author: "agent", agentRunId: job.run.id,
      text, notBefore: new Date(Math.floor(due)), idempotencyKey: `run:${job.run.id}:${n}` }, tx);
    if (row.conflict) throw new Error("WA_REPLY_CONFLICT");
    due += 1200 + Math.random() * 900 + Math.min(6000, Array.from(text).length * (30 + Math.random() * 10));
  }
}

export async function runNext(epoch: number, client: ClaudeClient, judge: JudgeClient, notify: Notify = sendPushToUser, signal?: AbortSignal) {
  await recoverRuns(epoch, notify, true);
  const job = await claim(epoch);
  if (!job) return false;
  if (job === "followup") return runFollowUp(epoch, client, judge, signal);
  const { chat, run, link, config } = job;
  if (job.budget) {
    if (job.warn) await alertOwner(notify, link.userId, "budget");
    return true;
  }
  const totals = usage();
  const session = new ToolSession(job.scope);
  let result: { messages?: string[]; code?: "pricing" | "other" } = {};
  let failed = false;
  const active = async () => {
    const state = await activeConnection(epoch);
    const current = await db.waChat.findUnique({ where: { id: chat.id } });
    return !!(current && allowed(current, job) && state?.agentEnabled && state.ownerUserId === link.userId &&
      sessionOpen(state) && state.leaseEpoch === epoch);
  };
  if (!job.handoff) {
    try {
      const [thread, previous] = await Promise.all([
        readThread(chat.id, 60, undefined, run.lastInboundMessageId!), readPreviousReplies(chat.id),
      ]);
      // El agente agrupa turnos consecutivos. El límite del juez se aplica
      // sobre los mensajes individuales antes de agruparlos.
      const customer = thread.filter(m => !m.fromMe && m.author === "contact" && !m.revokedAt).slice(-5).map(messageText);
      // El juez y el validador siguen viendo la ventana completa. Sólo el
      // contexto del agente cambia la parte antigua por el resumen.
      // Nunca lanza: ante cualquier problema el agente sigue con el hilo.
      const context = withSummary(chat, thread, await summariesUsable(config.summariesEnabled));
      result = await respond({ client, judge, customer, previous: previous.map(messageText),
        gate: providerGate(epoch, link.userId, chat, run.id, c => allowed(c, job), context.summary ? config.summaryGeneration : undefined),
        model: run.model, effort: config.effort, facts: factsOf(config),
        messages: conversation(context.thread, chat, config, job.now, undefined, context.summary), session, totals, signal, active });
    } catch { failed = true; }
  }

  const outcome = await storeTransaction(async tx => {
    const state = await connection(tx, epoch);
    const now = await databaseNow(tx);
    const [c] = await tx.$queryRaw<WaChat[]>`SELECT * FROM "WaChat" WHERE id = ${chat.id} FOR UPDATE`;
    const finish = async (outcome: WaRunOutcome) => {
      await tx.waAgentRun.updateMany({ where: { id: run.id, outcome: null }, data: {
        ...totals, outcome, finishedAt: now, toolCallsEnc: c?.storage === "full" ? encrypt(JSON.stringify(session.calls)) : null,
      } });
      return outcome;
    };
    if (!c) return finish("aborted_human");
    if (!await tx.waAgentRun.findUnique({ where: { id: run.id, outcome: null }, select: { id: true } })) return;
    const stop = async (reason: WaRunOutcome) => {
      if (c.agentState === "running") await tx.waChat.update({ where: { id: c.id }, data: { ...idle, version } });
      return finish(reason);
    };
    if (c.agentState === "paused_human" || c.lastHumanOutAt?.getTime() !== chat.lastHumanOutAt?.getTime())
      return stop("aborted_human");
    if (!state.agentEnabled || state.ownerUserId !== link.userId || !sessionCanResume(state) ||
        !await tx.user.findUnique({ where: { id: link.userId, role: "platform_admin" }, select: { id: true } }) ||
        !allowed(c, job) || !await loadScope(tx, link.leadId, link.contactId, c.phoneE164!)) return stop("no_reply");
    // Una llamada al agente o al juez también puede cruzar el límite.
    const expired = +now > job.expiresAt;
    if (session.optedOut) {
      if (session.escalation) await escalate(tx, job, session.escalation, now, true);
      else await cancelForOptOut(tx, c.id);
      await tx.waChat.update({ where: { id: c.id }, data: {
        ...idle, agentState: "opted_out", optedOutAt: now, nextFollowUpAt: null, version,
      } });
      await dropSummaries(tx, [c.id]);
      if (!expired && result.messages && !signal?.aborted && sessionOpen(state)) {
        await queueReply(tx, job, result.messages.slice(0, 1), now);
        return finish(session.escalation ? "escalated" : "replied");
      }
      return finish(session.escalation ? "escalated" : "no_reply");
    }
    if (!sessionOpen(state) || signal?.aborted) {
      // El corte puede llegar mientras el agente o el juez están fuera de
      // la transacción. No confirmar efectos ni perder el plazo original.
      if (c.agentState === "pending") return finish("superseded");
      await tx.waChat.update({ where: { id: c.id }, data: {
        agentState: "pending", pendingSince: c.pendingSince ?? now, replyDueAt: c.replyDueAt ?? now, version,
      } });
      return finish("no_reply");
    }
    if (expired) {
      await escalate(tx, job, "stale_inbound", now);
      return finish("escalated");
    }
    if (failed) {
      if (c.agentState === "pending") return finish("superseded");
      return finish(await retryTurn(tx, job, now, config.businessHours, job.failures));
    }
    // Cambios administrativos y acuses no son mensajes pendientes. Las
    // intervenciones y cambios de permisos se comprueban antes por separado.
    const newerInbound = c.version !== run.chatVersionAtStart && c.agentState === "pending";
    if (newerInbound && !job.handoff) {
      const previous = await tx.waAgentRun.findMany({
        where: { chatId: c.id, id: { not: run.id } }, orderBy: [{ startedAt: "desc" }, { id: "desc" }],
        select: { outcome: true }, take: 2,
      });
      if (previous.length < 2 || !previous.every(r => r.outcome === "superseded")) {
        await tx.waChat.update({ where: { id: c.id }, data: {
          agentState: "pending", pendingSince: c.pendingSince ?? now, replyDueAt: c.replyDueAt ?? now, version,
        } });
        return finish("superseded");
      }
    }
    const reason: EscalationReason | undefined = job.handoff ? "reply_limit"
      : result.code === "other" ? "invalid_response" : result.code ?? session.escalation;
    if (!reason && !result.messages) return finish(await retryTurn(tx, job, now, config.businessHours, job.failures));
    if (!reason || session.escalation && !result.code) await session.commit(tx, c.id, link.leadId, link.contactId, link.userId, now);
    if (reason) await escalate(tx, job, reason, now);
    else if (!newerInbound) await tx.waChat.update({ where: { id: c.id }, data: { ...idle, version } });
    if (result.messages) await queueReply(tx, job, reason ? result.messages.slice(0, 1) : result.messages, now);
    return finish(reason ? "escalated" : "replied");
  });
  if (outcome === "escalated") await alertOwner(notify, link.userId);
  return true;
}
