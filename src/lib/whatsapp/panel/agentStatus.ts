import type { WaAgentMode, WaAgentState, WaEscalationCode, WaPauseReason, WaStorage } from "@prisma/client";

/**
 * Lo que está haciendo el agente en un chat, en términos del dueño. Se
 * deriva sólo de lo que guarda el almacén; la función es pura.
 */
export type AgentStatus =
  | { kind: "chat_off" }
  | { kind: "global_off" }
  | { kind: "not_connected" }
  | { kind: "excluded" }
  | { kind: "opted_out" }
  | { kind: "identity" }
  | { kind: "escalated"; code: WaEscalationCode | null }
  | { kind: "paused"; reason: WaPauseReason | null; until: string | null }
  | { kind: "no_phone" }
  | { kind: "running" }
  | { kind: "no_budget" }
  | { kind: "hourly_limit"; until: string | null }
  | { kind: "waiting"; at: string | null }
  | { kind: "outside_hours"; opensAt: string }
  | { kind: "ready" };

type Input = {
  chat: {
    agentMode: WaAgentMode; agentState: WaAgentState; storage: WaStorage;
    optedOutAt: Date | null; identityConflictAt: Date | null; phoneE164: string | null;
    pausedAt: Date | null; pausedReason: WaPauseReason | null;
    escalationCode: WaEscalationCode | null; replyDueAt: Date | null;
  };
  agentEnabled: boolean;
  /** WhatsApp abierto, sin baja pedida, con latido vigente y con dueño. */
  connectionOpen: boolean;
  pauseHoursAfterHuman: number | null;
  dailyBudgetRuns: number;
  /** El contador diario que usa el agente ya llegó al presupuesto. */
  dailyExhausted: boolean;
  maxRunsPerHour: number;
  /** Inicio de las ejecuciones de este chat en la última hora, de la más antigua a la más reciente. */
  runsLastHour: Date[];
  /** Próxima apertura del horario (igual a `now` si está dentro). */
  nextOpening: Date;
  now: Date;
};

const HOUR = 3_600_000;

/**
 * Mismo orden de comprobaciones que el agente (agent/schedule.ts onInbound y
 * agent/run.ts claim): si el agente no va a responder, el estado dice por qué.
 */
export function agentStatus(input: Input): AgentStatus {
  const { chat, now } = input;
  if (chat.storage === "excluded") return { kind: "excluded" };
  if (chat.optedOutAt || chat.agentState === "opted_out") return { kind: "opted_out" };
  if (chat.agentMode === "off") return { kind: "chat_off" };
  if (!input.agentEnabled) return { kind: "global_off" };
  if (!input.connectionOpen) return { kind: "not_connected" };
  if (chat.identityConflictAt) return { kind: "identity" };
  if (chat.agentState === "escalated") return { kind: "escalated", code: chat.escalationCode };
  if (chat.agentState === "paused_human") {
    const hours = input.pauseHoursAfterHuman ?? 0;
    const timed = hours > 0 && chat.pausedReason !== "manual" && chat.pausedAt;
    const until = timed ? new Date(+chat.pausedAt! + hours * HOUR) : null;
    // Pasado el plazo, el agente vuelve a responder al siguiente mensaje.
    if (!until || until > now) return { kind: "paused", reason: chat.pausedReason, until: until?.toISOString() ?? null };
  }
  if (!chat.phoneE164) return { kind: "no_phone" };
  if (chat.agentState === "running") return { kind: "running" };
  if (input.dailyBudgetRuns <= 0 || input.dailyExhausted) return { kind: "no_budget" };
  const recent = input.runsLastHour.filter(at => +at > +now - HOUR).sort((a, b) => +a - +b);
  if (recent.length >= input.maxRunsPerHour) {
    // Se libera cuando salga de la ventana la ejecución que sobra.
    const freeing = input.maxRunsPerHour > 0 ? recent[recent.length - input.maxRunsPerHour] : null;
    return { kind: "hourly_limit", until: freeing ? new Date(+freeing + HOUR).toISOString() : null };
  }
  if (chat.agentState === "pending") return { kind: "waiting", at: chat.replyDueAt?.toISOString() ?? null };
  if (+input.nextOpening > +now) return { kind: "outside_hours", opensAt: input.nextOpening.toISOString() };
  return { kind: "ready" };
}

/** Inicio del día civil actual en una zona horaria (también con horario de verano). */
export function startOfDayIn(timeZone: string, now: Date): Date {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(now).map(p => [p.type, p.value]));
  const local = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  const offset = local - Math.floor(+now / 1000) * 1000;
  return new Date(Date.UTC(+parts.year, +parts.month - 1, +parts.day) - offset);
}
