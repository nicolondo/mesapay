import type { JudgeClient } from "@/lib/whatsapp/agent/judge";
import type { ClaudeClient } from "@/lib/whatsapp/agent/client";
import { runSummary, type SummaryClient } from "@/lib/whatsapp/agent/summary";
import { hasFollowUpTrigger } from "@/lib/whatsapp/agent/followUpPolicy";
import { recoverRuns, runNext } from "@/lib/whatsapp/agent/run";
import { databaseNow } from "@/lib/whatsapp/store/clock";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { db } from "@/lib/db";
import { clearAll } from "@/lib/whatsapp/store/authKeys";
import { acquire, activeConnection, authFailure, confirmStableAuth, releaseClosedSocket, renew, writeConnection } from "@/lib/whatsapp/store/connection";
import type { Transport, TransportEvent, WireMessage } from "@/lib/whatsapp/transport";
import { drainHistory, inbound, revoke, stageHistory } from "./inbound";
import { ContactHints, identity, pair, reconcilePage, type IdentitySession } from "./identities";
import { MEDIA_HISTORY_INTERVAL_MS, MEDIA_LANE } from "@/lib/whatsapp/media";
import { downloadNextMedia, dropPendingMedia, recoverMedia } from "./media";
import { acknowledge, recoverSending, rejected, sendNext } from "./outbound";

type Factory = (epoch: number) => Promise<Transport>;
type Session = IdentitySession & { open: boolean };
type Change = Parameters<typeof writeConnection>[0];

const highWater = 128;
const fatalClose = new Map<number, NonNullable<Change["lastError"]>>([
  [440, "connection_replaced"], [405, "wa_web_version_rejected"], [403, "forbidden"], [411, "multidevice_mismatch"],
]);

export function retryDelay(attempt: number) {
  const base = Math.min(60_000, 1000 * 2 ** Math.min(6, attempt));
  return Math.floor(base * (0.75 + Math.random() * 0.5));
}

export class WhatsAppWorker {
  private readonly owner = randomUUID();
  private epoch = 0;
  private current?: Session;
  private retryAt = 0;
  private failures = 0;
  private events = Promise.resolve();
  private staging = Promise.resolve();
  private stopping = false;
  private queued = 0;
  private replaying = false;
  private recoverAgent = false;
  private throttled?: Session;
  private readonly persisting = new Set<Promise<void>>();
  private spill?: { messages: WireMessage[]; saved: Promise<void>; flush: () => void };
  get pendingMessages() { return this.queued + (this.spill?.messages.length ?? 0); }
  private failed = false;
  private historyAt = 0;
  private readonly shutdown = new AbortController();

  constructor(private readonly factory: Factory,
    private readonly ai?: { agent: ClaudeClient; judge: JudgeClient; summary?: SummaryClient }) {}

  private async publish(data: Change) {
    await writeConnection(data, this.epoch);
    if (data.status) console.info("wa:state", data.status, data.lastError ?? "");
  }

  async start() {
    const epoch = await acquire(this.owner);
    if (!epoch) return false;
    this.epoch = epoch;
    if (!await hasFollowUpTrigger()) console.warn("wa:followup", "missing_trigger");
    this.replaying = await this.hasLiveBacklog();
    await recoverSending(epoch);
    await recoverMedia(epoch);
    this.recoverAgent = !!this.ai;
    await this.publish({ lastHeartbeatAt: await databaseNow(), qr: null });
    return true;
  }

  async heartbeat() {
    if (!await renew(this.owner, this.epoch)) {
      this.failed = true;
      this.requestStop();
      await this.closeSocket();
      return false;
    }
    await this.publish({ lastHeartbeatAt: await databaseNow() });
    if (this.current?.open) await confirmStableAuth(this.epoch);
    return true;
  }

  private async closeSocket(logout = false) {
    const session = this.current;
    if (!session) return;
    session.abort.abort();
    if (this.throttled === session) {
      session.socket.pauseInput(false);
      this.throttled = undefined;
    }
    try {
      if (logout) await session.socket.logout();
    } finally {
      try { await session.socket.close(); }
      finally { if (this.current === session) this.current = undefined; }
    }
  }

  private async disconnected(code: number, pairingExpired = false) {
    await this.closeSocket();
    await recoverSending(this.epoch);
    if (pairingExpired) {
      await clearAll(this.epoch);
      await this.publish({ status: "disconnected", desiredState: "disconnected", lastError: "pairing_expired", agentEnabled: false });
      return;
    }
    if (code === 401) {
      await clearAll(this.epoch);
      await dropPendingMedia(this.epoch);
      await this.publish({ status: "logged_out", desiredState: "disconnected", lastError: "logged_out", agentEnabled: false, connectedAt: null, phoneE164: null, displayName: null });
      return;
    }
    const terminal = fatalClose.get(code);
    if (terminal) {
      await this.publish({ status: "error", lastError: terminal });
      return;
    }
    this.retryAt = code === 515 ? 0 : Date.now() + retryDelay(this.failures++);
    await this.publish({ status: "connecting", lastError: code === 515 ? null : "network_retry" });
    if (code === 515 && !this.stopping) await this.applyDesiredState();
  }

  private async handle(event: TransportEvent, session: Session) {
    switch (event.type) {
      case "qr": {
        const remaining = event.expiresAt.getTime() - Date.now();
        const expiresAt = new Date((await databaseNow()).getTime() + remaining);
        return this.publish({ status: "pairing", qr: { value: event.value, expiresAt } });
      }
      case "open":
        this.failures = this.retryAt = 0;
        await this.publish({
          status: "open", phoneE164: event.phone ?? null, displayName: event.displayName ?? null,
          connectedAt: await databaseNow(), lastError: null,
        });
        // Esperar a que haya sesión antes de recuperar turnos huérfanos.
        // En un 515 bajo el mismo arriendo aún puede terminar el turno anterior.
        if (this.recoverAgent) {
          await recoverRuns(this.epoch);
          this.recoverAgent = false;
        }
        await reconcilePage(session, this.epoch);
        session.open = true;
        break;
      case "close": return this.disconnected(event.code, event.pairingExpired);
      case "identity": {
        const ids = pair(event.identity);
        if (ids) {
          session.hints.remember(ids);
          await identity(session.hints.enrich(ids), this.epoch);
        }
        break;
      }
      case "message": {
        const ids = pair(event.message);
        if (ids) await inbound({ ...event.message, ...session.hints.enrich(ids) }, this.epoch);
        break;
      }
      case "ack": await acknowledge(event.messageId, this.epoch); break;
      case "rejected": return rejected(event.messageId, event.code, this.epoch);
      case "revoke": return revoke(event.jid, event.messageId, this.epoch, event.timestampMs);
      case "auth_error": return this.fatal(event.transient ? "auth_failed" : "auth_error");
    }
  }

  private fail = () => this.fatal();
  private failure?: Promise<void>;

  fatal(code: "auth_error" | "auth_failed" | "worker_failed" = "worker_failed") {
    this.failed = true;
    this.requestStop();
    console.error("wa:fatal", code);
    this.failure ??= (code === "auth_failed" ? authFailure(this.epoch)
      : this.publish({ status: "error", lastError: code })).catch(() => {});
    return this.failure;
  }

  private async hasLiveBacklog() {
    return !!await db.waHistoryBatch.findFirst({ where: { live: true, failedAt: null }, select: { id: true } });
  }

  private resumeInput() {
    if (!this.throttled || this.persisting.size || this.queued > highWater / 2) return;
    this.throttled.socket.pauseInput(false);
    this.throttled = undefined;
  }

  // Pausar la lectura TCP no detiene la entrega síncrona de un upsert ya
  // emitido. Sellar ese resto en bloques acotados sin encadenar sus eventos.
  private persistLive(session: Session, message: WireMessage) {
    this.replaying = true;
    if (!this.throttled && !this.stopping && (this.queued >= highWater || this.persisting.size)) {
      session.socket.pauseInput(true);
      this.throttled = session;
    }
    if (!this.spill) {
      const messages: WireMessage[] = [];
      let flush!: () => void;
      const saved = new Promise<void>(resolve => {
        flush = () => {
          if (this.spill?.messages !== messages) return;
          this.spill = undefined;
          resolve(stageHistory(this.epoch, messages, [], true));
        };
      }).catch(this.fail).finally(() => {
        this.persisting.delete(saved);
        this.resumeInput();
      });
      this.persisting.add(saved);
      this.spill = { messages, saved, flush };
      queueMicrotask(flush);
    }
    const batch = this.spill;
    batch.messages.push(message);
    if (batch.messages.length >= highWater) batch.flush();
    return batch.saved;
  }

  private receive(session: Session, event: TransportEvent) {
    if (this.current !== session) return Promise.resolve();
    if (event.type === "history") {
      // No poner el historial delante del tráfico vivo, ni soltarlo al apagar.
      this.staging = this.staging.then(async () => {
        await stageHistory(this.epoch, event.messages, event.identities, false, session.hints);
        session.cursor = "";
      });
      this.staging = this.staging.catch(this.fail);
      return this.staging;
    }
    if (event.type === "message") {
      if (this.stopping || this.replaying || this.queued >= highWater) return this.persistLive(session, event.message);
      this.queued++;
    }
    const result = this.events.then(async () => {
      if (this.stopping && event.type === "message") {
        void this.persistLive(session, event.message);
        return;
      }
      // Un evento de datos ya aceptado fue acusado por Baileys. Persistirlo
      // aunque el socket haya cerrado mientras esperaba en la cola.
      const data = ["message", "identity", "ack", "rejected", "revoke", "auth_error"].includes(event.type);
      if (data || (this.current === session && !this.stopping)) await this.handle(event, session);
    }).finally(() => {
      if (event.type === "message") this.queued--;
      this.resumeInput();
    });
    this.events = result.catch(this.fail);
    return result;
  }

  // El bucle de control y los cambios del socket se serializan. connect()
  // instala escuchas, sin esperar la vinculación del teléfono.
  control() {
    const work = this.events.then(() => this.applyDesiredState());
    this.events = work.catch(this.fail);
    return work;
  }

  private async applyDesiredState() {
    if (this.stopping) return;
    const state = await activeConnection(this.epoch);
    if (state?.leaseOwner !== this.owner) {
      this.fail();
      await this.closeSocket();
      return;
    }
    if (state.desiredState === "disconnected") {
      if (!state.disconnectRequestedAt && !this.current && state.status === "logged_out") return;
      const saved = await db.waAuthKey.findFirst({ select: { keyId: true } });
      if (!state.disconnectRequestedAt && !this.current && state.status === "disconnected" && !saved) return;
      let failed = false;
      try {
        // El dueño pudo solicitar la desvinculación mientras se reiniciaba el
        // servicio. Abrir sólo para revocar la sesión, nunca tras 440 o 405.
        if (!this.current && saved && state.connectedAt) {
          if (state.status === "error") failed = true;
          else {
            const socket = await this.factory(this.epoch);
            try {
              await socket.connect(async () => {});
              await socket.logout();
            } finally { await socket.close(); }
          }
        } else await this.closeSocket(true);
      } catch {
        failed = true;
      }
      await clearAll(this.epoch);
      await dropPendingMedia(this.epoch);
      await recoverSending(this.epoch);
      this.retryAt = this.failures = 0;
      await this.publish({
        status: "disconnected", lastError: failed ? "logout_failed" : null,
        agentEnabled: false, phoneE164: null, displayName: null, connectedAt: null,
      });
      return;
    }
    if (state.authRetryAt && state.authRetryAt > await databaseNow()) return;
    if (state.authFailureCount >= 5) return;
    if (this.current || Date.now() < this.retryAt || state.status === "error" &&
        (state.lastError === "auth_error" || [...fatalClose.values()].some(code => code === state.lastError))) return;
    await this.publish({ status: "connecting", lastError: null });
    const session: Session = { socket: await this.factory(this.epoch), abort: new AbortController(), hints: new ContactHints(), open: false };
    this.current = session;
    try {
      await session.socket.connect(event => this.receive(session, event));
    } catch {
      await this.disconnected(408);
    }
  }

  async send() {
    const session = this.current;
    if (session?.open && !this.stopping && !this.replaying) await sendNext(this.epoch, session.socket, session.abort.signal);
  }

  // Descargas de adjuntos en su propio bucle, nunca en la cola de eventos.
  async media() {
    const session = this.current;
    if (session?.open && !this.stopping) {
      // El historial toma turno como mucho una vez cada MEDIA_HISTORY_INTERVAL_MS.
      const history = Date.now() >= this.historyAt;
      const lane = await downloadNextMedia(this.epoch, session.socket, session.abort.signal, history);
      if (lane === MEDIA_LANE.history) this.historyAt = Date.now() + MEDIA_HISTORY_INTERVAL_MS;
    }
    // Siempre espaciar: como mucho una descarga por intervalo.
    return false;
  }

  async drain() {
    if (this.replaying) {
      if (this.persisting.size || this.queued) return false;
      const pending = await this.hasLiveBacklog();
      if (this.persisting.size || this.queued) return false;
      this.replaying = pending;
    }
    const session = this.current?.open ? this.current : undefined;
    const drained = await drainHistory(this.epoch, () => this.stopping, session);
    if (session && session.cursor !== undefined && !this.stopping) await reconcilePage(session, this.epoch);
    return drained || session?.cursor !== undefined;
  }

  requestStop() {
    this.stopping = true;
    this.shutdown.abort();
    this.current?.abort.abort();
  }

  async stop() {
    this.requestStop();
    try {
      await this.closeSocket().catch(this.fail);
      await this.events;
      await Promise.all(this.persisting);
      await this.staging;
      await this.failure;
    } finally {
      if (this.epoch) await releaseClosedSocket(this.owner, this.epoch);
    }
  }

  async run(changed: () => Promise<boolean>) {
    const sleep = (ms: number) => wait(ms, undefined, { signal: this.shutdown.signal }).catch(() => {});
    const loop = async (action: () => Promise<unknown>, interval: number) => {
      try {
        while (!this.stopping) {
          const busy = await action();
          if (!busy) await sleep(interval);
        }
      } catch { await this.fail(); }
    };
    try {
      if (!await this.start()) return 0;
      await Promise.all([
        loop(async () => {
          if (await changed()) { this.requestStop(); return; }
          await this.control();
        }, 1000),
        loop(async () => { await this.heartbeat(); }, 10_000),
        loop(() => this.send(), 500),
        loop(async () => {
          const session = this.current;
          if (this.ai && !this.replaying && session?.open) return runNext(this.epoch, this.ai.agent, this.ai.judge, undefined, session.abort.signal);
        }, 1000),
        // Resúmenes por chat: apagados salvo en Ajustes. Un reclamo por vuelta,
        // con su propio tope diario y sin tocar los turnos del agente.
        loop(async () => {
          const summary = this.ai?.summary;
          // Un fallo del resumen no detiene el worker: el agente sigue con el hilo.
          if (summary && !this.replaying && this.current?.open) return runSummary(this.epoch, summary, this.shutdown.signal)
            .catch(() => { console.error("wa:summary_failed"); return false; });
        }, 30_000),
        loop(() => this.drain(), 1000),
        loop(() => this.media(), 1500),
      ]);
      return this.failed ? 1 : 0;
    } finally {
      await this.stop();
    }
  }
}
