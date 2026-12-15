import type { WaAgentMode, WaAgentState, WaEscalationCode, WaPauseReason, WaRunOutcome, WaStorage } from "@prisma/client";

/**
 * Lo que está haciendo el agente en un chat, en términos del dueño. Se
 * deriva sólo de lo que guarda el almacén; la función es pura.
 */
export type AgentStatus =
  | { kind: "chat_off" }
  | { kind: "global_off" }
  | { kind: "excluded" }
  | { kind: "opted_out" }
  | { kind: "identity" }
  | { kind: "escalated"; code: WaEscalationCode | null }
  | { kind: "paused"; reason: WaPauseReason | null; until: string | null }
  | { kind: "running" }
  | { kind: "waiting"; at: string | null }
  | { kind: "no_budget" }
  | { kind: "outside_hours"; opensAt: string }
  | { kind: "ready" };

type Input = {
  chat: {
    agentMode: WaAgentMode; agentState: WaAgentState; storage: WaStorage;
    optedOutAt: Date | null; identityConflictAt: Date | null;
    pausedAt: Date | null; pausedReason: WaPauseReason | null;
    escalationCode: WaEscalationCode | null; replyDueAt: Date | null;
  };
  agentEnabled: boolean;
  pauseHoursAfterHuman: number | null;
  dailyBudgetRuns: number;
  /** Resultado de la última ejecución de hoy, si la hubo. */
  lastOutcomeToday: WaRunOutcome | null;
  /** Próxima apertura del horario (igual a `now` si está dentro). */
  nextOpening: Date;
  now: Date;
};

export function agentStatus(input: Input): AgentStatus {
  const { chat, now } = input;
  if (chat.storage === "excluded") return { kind: "excluded" };
  if (chat.optedOutAt || chat.agentState === "opted_out") return { kind: "opted_out" };
  if (chat.agentMode === "off") return { kind: "chat_off" };
  if (!input.agentEnabled) return { kind: "global_off" };
  if (chat.identityConflictAt) return { kind: "identity" };
  if (chat.agentState === "escalated") return { kind: "escalated", code: chat.escalationCode };
  if (chat.agentState === "paused_human") {
    const hours = input.pauseHoursAfterHuman ?? 0;
    const timed = hours > 0 && chat.pausedReason !== "manual" && chat.pausedAt;
    const until = timed ? new Date(+chat.pausedAt! + hours * 3_600_000) : null;
    // Pasado el plazo, el agente vuelve a responder al siguiente mensaje.
    if (!until || until > now) return { kind: "paused", reason: chat.pausedReason, until: until?.toISOString() ?? null };
  }
  if (chat.agentState === "running") return { kind: "running" };
  if (chat.agentState === "pending") return { kind: "waiting", at: chat.replyDueAt?.toISOString() ?? null };
  if (input.dailyBudgetRuns <= 0 || input.lastOutcomeToday === "budget") return { kind: "no_budget" };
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
