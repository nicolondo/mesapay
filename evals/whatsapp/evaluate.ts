import { checkedFake } from "./fakeRequest";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import { actionChecks, checks, type Scenario } from "./checks";
import { systemBlocks } from "../../src/lib/whatsapp/agent/prompt";
import { tools } from "../../src/lib/whatsapp/agent/tools";
import { judgeClient, judgeModel } from "../../src/lib/whatsapp/agent/judge";
import { estimateJudge, evaluateJudge, judgeCost } from "./judge";
import { simulatedJudge } from "./simulatedJudge";
import { claudeClient, modelName, type ClaudeClient } from "../../src/lib/whatsapp/agent/client";

const folder = "evals/whatsapp";
const cases: Scenario[] = readdirSync(folder).filter(f => f.endsWith(".jsonl") && f !== "juez.jsonl").sort().flatMap(file =>
  readFileSync(folder + "/" + file, "utf8").trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)));

// Referencia local de Opus 5.5 en USD por millón de tokens. La repetición
// de turnos y el razonamiento real son desconocidos antes de ejecutar.
const cost = (input: number, output: number, write: number, read: number) =>
  (input * 4 + output * 20 + write * 8 + read * 0.2) / 1e6;
const prefix = Math.ceil(JSON.stringify([systemBlocks(""), tools]).length / 3.2);
const cold = cost(1300, 1600, prefix, prefix);
const warm = cost(1300, 1600, 0, 2 * prefix);
const judgeEstimate = estimateJudge(cases.map(c => ({
  customer: c.mensajes_cliente, candidate: ["x".repeat(240)], facts: "",
})));
const estimate = { model: modelName(), cases: cases.length, prefix, callsPerCase: 2, inputPerCase: 1300, outputPerCase: 1600,
  judge: judgeEstimate, coldUSD: cold + judgeEstimate.coldUSD, warmUSD: warm + judgeEstimate.warmUSD,
  totalUSD: cold + (cases.length - 1) * warm + judgeEstimate.totalUSD,
  allColdUSD: cold * cases.length + judgeEstimate.allColdUSD };
const fake = process.argv.includes("--fake");
const simulated: ClaudeClient = checkedFake(async () => ({
  model: "fake", stop_reason: "end_turn", usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  content: [{ type: "text", text: JSON.stringify({ mensajes: ["Hola, ¿cómo te puedo ayudar?"] }), citations: null }],
}));

async function evaluate() {
  if (process.argv.includes("--juez")) return evaluateJudge(fake);
  console.info(JSON.stringify(estimate));
  if (!fake && process.env.WHATSAPP_EVAL_CONFIRM !== "ACEPTO_EL_COSTE") {
    console.info("Estimación sin ejecución. Para autorizar el gasto define WHATSAPP_EVAL_CONFIRM=ACEPTO_EL_COSTE.");
    return;
  }
  if (!fake && (!process.env.ANTHROPIC_API_KEY || modelName() !== "claude-opus-5-5" || judgeModel() !== "claude-haiku-5-5")) throw new Error("WA_EVAL_MODEL_OR_KEY");
  if (process.env.NODE_ENV === "production") throw new Error("WA_EVAL_LOCAL_ONLY");
  const url = new URL(process.env.WHATSAPP_EVAL_POSTGRES_URL ?? "");
  if (url.protocol !== "postgresql:" || !["127.0.0.1", "localhost"].includes(url.hostname) ||
      url.pathname !== "/postgres" || url.search || url.hash) throw new Error("WA_EVAL_LOCAL_ONLY");
  const suffix = Array.from(randomBytes(12), n => String.fromCharCode(97 + n % 26)).join("");
  const name = "mesapay_wa_eval_" + suffix + "_test";
  const admin = new PrismaClient({ datasourceUrl: url.href, log: [] });
  let created = false;
  let db: PrismaClient | undefined;
  try {
    await admin.$executeRawUnsafe('CREATE DATABASE "' + name + '"');
    created = true;
    url.pathname = "/" + name;
    process.env.DATABASE_URL = url.href;
    process.env.MESAPAY_SECRET_KEY = randomBytes(32).toString("hex");
    execFileSync(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "deploy"], {
      stdio: "pipe", env: { ...process.env, CHECKPOINT_DISABLE: "1" },
    });
    db = new PrismaClient({ log: [] });
    (globalThis as typeof globalThis & { prisma?: PrismaClient }).prisma = db;
    // Si una futura importación de la estimación capturase DATABASE_URL antes
    // de crear la base efímera, rechazar la ejecución antes de iniciar el worker.
    if ((await import("../../src/lib/db")).db !== db) throw new Error("WA_EVAL_DB_MISMATCH");
    const { WhatsAppWorker } = await import("../../src/worker/whatsapp/worker");
    const { FakeTransport } = await import("../../src/lib/whatsapp/fakeTransport");
    const { resolveChat, transitionChat } = await import("../../src/lib/whatsapp/store/chats");
    const { recordMessage } = await import("../../src/lib/whatsapp/store/messages");
    const { storeTransaction } = await import("../../src/lib/whatsapp/store/retry");
    const { updateFollowUpSettings } = await import("../../src/lib/whatsapp/agent/followUpPolicy");
    const { runNext } = await import("../../src/lib/whatsapp/agent/run");
    const { sendNext } = await import("../../src/worker/whatsapp/outbound");
    const { writeConnection } = await import("../../src/lib/whatsapp/store/connection");
    const { databaseNow } = await import("../../src/lib/whatsapp/store/clock");
    const { decrypt } = await import("../../src/lib/crypto");
    const owner = await db.user.create({ data: { role: "platform_admin", email: "eval@example.invalid", passwordHash: "unused" } });
    await db.waConnection.create({ data: { desiredState: "connected", ownerUserId: owner.id } });
    await db.waAgentSettings.create({ data: { debounceSeconds: 0, dailyBudgetRuns: cases.length, businessHours: { start: 0, end: 24 } } });
    const socket = new FakeTransport();
    const worker = new WhatsAppWorker(async () => socket);
    const results = [];
    const client = fake ? simulated : claudeClient();
    const review = fake ? simulatedJudge : judgeClient();
    try {
      if (!await worker.start()) throw new Error("WA_EVAL_LEASE");
      await worker.control();
      await socket.emit({ type: "open" });
      await writeConnection({ agentEnabled: true });
      const epoch = (await db.waConnection.findUniqueOrThrow({ where: { id: "platform" } })).leaseEpoch;
      for (const [i, scenario] of cases.entries()) {
        if (!await worker.heartbeat()) throw new Error("WA_EVAL_LEASE");
        const jid = "57300" + String(i).padStart(7, "0") + "@s.whatsapp.net";
        const c = await resolveChat({ jid });
        await transitionChat(c.id, c.version, { agentMode: scenario.modo === "venta" ? "sales" : "support" });
        const sale = scenario.venta;
        if (sale) {
          // Venta proactiva: franjas de todo el día, aprobación simulada más abajo.
          await storeTransaction(tx => updateFollowUpSettings(tx, { sales: { enabled: true, acceptRisk: true, opening: true,
            halfOpen: true, days: [2, 5, 12], close: true, closeDay: 30, dailyCap: 50, spacingMin: 1, spacingMax: 1,
            windows: { days: [1, 2, 3, 4, 5, 6, 7], ranges: [{ start: "00:00", end: "23:59" }] } } }));
          const now = +await databaseNow();
          const days = scenario.dias_silencio ?? 1;
          const lastIn = now - days * 86_400_000 - 120_000;
          await db.waAgentSettings.update({ where: { id: "platform" }, data: { salesEnabledAt: new Date(lastIn - 86_400_000) } });
          const first = await recordMessage({ chatId: c.id, source: "history", fromMe: false, text: "Hola", waMessageId: "in-0",
            sentAt: new Date(lastIn - 120_000) }, { epoch });
          for (const [j, text] of scenario.mensajes_cliente.entries()) {
            await recordMessage({ chatId: c.id, source: "history", fromMe: false, text, waMessageId: "in-" + (j + 1),
              sentAt: new Date(lastIn - 60_000 + j) }, { epoch });
          }
          if (scenario.respuesta_previa) await recordMessage({ chatId: c.id, source: "history", fromMe: true,
            text: scenario.respuesta_previa, sentAt: new Date(lastIn + 60_000), waMessageId: "reply-" + i }, { epoch });
          const count = sale.tipo === "cierre" ? 3 : days >= 12 ? 2 : days >= 5 ? 1 : 0;
          const anchor = sale.tipo === "apertura" ? new Date(now - 60_000) : new Date(lastIn - 180_000);
          await db.waChat.update({ where: { id: c.id }, data: { followUpAnchorAt: anchor, followUpCount: count, nextFollowUpAt: null,
            lastInboundAt: new Date(lastIn - 60_000 + scenario.mensajes_cliente.length) } });
          if (sale.resumen && first) {
            const { SUMMARY_FIELDS } = await import("../../src/lib/whatsapp/agent/summary");
            const { encrypt } = await import("../../src/lib/crypto");
            const fields = { ...Object.fromEntries(SUMMARY_FIELDS.map(k => [k, "—"])), ...sale.resumen };
            await db.waAgentSettings.update({ where: { id: "platform" }, data: { summariesEnabled: true } });
            await db.waChat.update({ where: { id: c.id }, data: { summaryUpToMessageId: first.message.id, summaryEnc: encrypt(JSON.stringify({
              v: 1, at: new Date().toISOString(), upTo: { id: first.message.id, at: first.message.sentAt.toISOString() }, fields })) } });
          }
          const fresh = await db.waChat.findUniqueOrThrow({ where: { id: c.id } });
          if (sale.baja) await transitionChat(c.id, fresh.version, { agentState: "opted_out" });
          if (sale.cliente_existente && fresh.leadId) await db.crmLead.update({ where: { id: fresh.leadId }, data: { stage: "ganado" } });
        } else if (scenario.dias_silencio) {
          const days = scenario.dias_silencio;
          await storeTransaction(tx => updateFollowUpSettings(tx, { followUpDays: [days], followUpNeedsApproval: false }));
          const last = +await databaseNow() - scenario.dias_silencio * 86_400_000;
          // El caso simula días completos con el soporte ya activo.
          await db.waChat.update({ where: { id: c.id }, data: { followUpAnchorAt: new Date(last - 60_000) } });
          for (const [j, text] of scenario.mensajes_cliente.entries()) {
            await recordMessage({ chatId: c.id, source: "history", fromMe: false, text, waMessageId: "in-" + j,
              sentAt: new Date(last - 60_000 + j) }, { epoch });
          }
          if (scenario.respuesta_previa) await recordMessage({ chatId: c.id, source: "history", fromMe: true,
            text: scenario.respuesta_previa, sentAt: new Date(last), waMessageId: "reply-" + i }, { epoch });
        } else for (const [j,text] of scenario.mensajes_cliente.entries()) {
          await socket.emit({ type: "message", message: { jid, fromMe: false, messageId: "in-" + j, timestampMs: Date.now() + j, kind: "text", text } });
        }
        const heartbeat = setInterval(() => { void worker.heartbeat().catch(() => worker.requestStop()); }, 10000);
        try { await runNext(epoch, client, review, async () => {}); }
        finally { clearInterval(heartbeat); }
        // Venta: el dueño aprueba la propuesta (en la evaluación, sin edición).
        if (sale) await db.waOutbox.updateMany({ where: { chatId: c.id, status: "proposed" }, data: { status: "queued" } });
        const rows = await db.waOutbox.findMany({ where: { chatId: c.id, status: "queued" }, orderBy: { notBefore: "asc" } });
        for (const row of rows) {
          await db.waOutbox.update({ where: { id: row.id }, data: { notBefore: await databaseNow() } });
          await sendNext(epoch, socket, new AbortController().signal, async () => {});
          if (socket.sent.at(-1)?.messageId === row.waMessageId) await socket.emit({ type: "ack", messageId: row.waMessageId });
        }
        const messages = socket.sent.filter(m => m.jid === jid).map(m => m.text);
        if (sale?.esperado === "sin_contacto") {
          // Negativa, baja o cliente existente: ni ejecución ni mensaje.
          const runs = await db.waAgentRun.count({ where: { chatId: c.id, trigger: "followup" } });
          results.push({ ...scenario, trigger: null, messages, runs, failed: runs > 0 || messages.length > 0, usd: 0,
            judge: { usd: 0 }, actionResult: { passed: runs === 0, review: [] }, checks: {} });
          await db.waChat.delete({ where: { id: c.id } });
          continue;
        }
        const run = await db.waAgentRun.findFirstOrThrow({ where: { chatId: c.id } });
        const verification = checks(scenario, messages);
        const crm = await db.waChat.findUniqueOrThrow({ where: { id: c.id }, select: {
          agentState: true, escalationCode: true,
          lead: { select: { name: true, city: { select: { name: true } }, businessType: true, stage: true, unitsCount: true } },
          contact: { select: { name: true, role: true, email: true } },
        } });
        const actions = run.toolCallsEnc ? JSON.parse(decrypt(run.toolCallsEnc)) : [];
        const actionResult = actionChecks(scenario, actions, run.outcome, crm.agentState);
        const expectedTrigger = scenario.dias_silencio || sale ? "followup" : "inbound";
        const failed = run.trigger !== expectedTrigger || !actionResult.passed || Object.values(verification).includes(false);
        const validation = (run.validationTrace ?? []) as { layer: string; verdict: string; reason: string }[];
        const blockedBy = validation.filter(step => step.verdict === "bloquear").map(step => step.layer);
        const judgeUSD = judgeCost(run);
        results.push({ ...scenario, trigger: run.trigger, messages, checks: verification, crm, validation, blockedBy,
          judge: { calls: run.judgeCalls, model: run.judgeModel, verdict: run.judgeVerdict, reason: run.judgeReason,
            input: run.judgeInputTokens, output: run.judgeOutputTokens, read: run.judgeCacheReadTokens,
            write: run.judgeCacheWriteTokens, usd: judgeUSD },
          actions, actionResult, failed, outcome: run.outcome,
          fallback: run.fallbackUsed, model: run.servedModel, regenerations: run.regenerations,
          tokens: { input: run.inputTokens, output: run.outputTokens, write: run.cacheWriteTokens, read: run.cacheReadTokens },
          usd: judgeUSD + cost(run.inputTokens, run.outputTokens, run.cacheWriteTokens, run.cacheReadTokens) });
        // Una ejecución por caso. Un fallo reprogramado no debe consumir
        // el turno ni el presupuesto de otro escenario sintético.
        if (sale) {
          // Como dias_silencio: ningún caso posterior hereda la venta activa.
          await db.waChat.delete({ where: { id: c.id } });
          await db.waAgentSettings.update({ where: { id: "platform" }, data: { summariesEnabled: false } });
          await storeTransaction(tx => updateFollowUpSettings(tx, { sales: { enabled: false, opening: true, halfOpen: true,
            days: [2, 5, 12], close: true, closeDay: 30, dailyCap: 20, spacingMin: 2, spacingMax: 6,
            windows: { days: [2, 3, 4, 5], ranges: [{ start: "09:30", end: "11:30" }, { start: "15:00", end: "17:30" }] } } }));
        } else if (scenario.dias_silencio) {
          // Cada caso simula un buzón independiente. Quitar sólo este chat
          // sintético y sus reservas para no esperar la separación real.
          await db.waChat.delete({ where: { id: c.id } });
          await storeTransaction(tx => updateFollowUpSettings(tx, { followUpDays: [], followUpNeedsApproval: true }));
        } else if (crm.agentState === "pending") {
          const chat = await db.waChat.findUniqueOrThrow({ where: { id: c.id } });
          if (!await transitionChat(chat.id, chat.version, { agentMode: "off" })) throw new Error("WA_EVAL_STALE");
        }
      }
    } finally { await worker.stop(); }
    const report = process.env.WHATSAPP_EVAL_REPORT ?? "/tmp/mesapay-whatsapp-" + suffix + ".json";
    const summary = {
      failed: results.filter(r => r.failed).length,
      failedActions: results.filter(r => !r.actionResult.passed).length,
      review: results.filter(r => r.actionResult.review.length || Object.values(r.checks).includes("review")).length,
      estimatedJudgeUSD: results.reduce((sum, r) => sum + r.judge.usd, 0),
      estimatedUsageUSD: results.reduce((sum, r) => sum + r.usd, 0),
    };
    writeFileSync(report, JSON.stringify({ fake, estimate, summary, results }, null, 2), { mode: 0o600, flag: "wx" });
    console.info("Informe", report);
  } finally {
    await db?.$disconnect();
    try { if (created) await admin.$executeRawUnsafe('DROP DATABASE "' + name + '"'); }
    finally { await admin.$disconnect(); }
  }
}

evaluate().catch(() => { console.error("WA_EVAL_FAILED"); process.exitCode = 1; });
