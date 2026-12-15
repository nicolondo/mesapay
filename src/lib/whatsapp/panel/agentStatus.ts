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
  | { kind: "loop_limit"; until: string | null }
  | { kind: "no_budget" }
  | { kind: "hourly_limit"; until: string | null }
  | { kind: "waiting"; at: string | null }
  | { kind: "outside_hours"; opensAt: string }
  | { kind: "ready" };

type Window = { blocked: boolean; blockedUntil: Date | null };

/** Lo que devuelve agentAvailability del agente, más el latido que mira el panel. */
export type AvailabilityInput = {
  agentEnabled: boolean;
  /** Sesión abierta, dueño válido y servicio con latido vigente. */
  connectionOpen: boolean;
  paused: boolean;
  outsideHoursUntil: Date | null;
  dailyBudget: "zero" | "exhausted" | "ok";
  hourly: Window;
  loop: Window;
};

type Input = AvailabilityInput & {
  chat: {
    agentMode: WaAgentMode; agentState: WaAgentState; storage: WaStorage;
    optedOutAt: Date | null; identityConflictAt: Date | null; phoneE164: string | null;
    pausedAt: Date | null; pausedReason: WaPauseReason | null;
    escalationCode: WaEscalationCode | null; replyDueAt: Date | null;
  };
  /** Sólo para decir hasta cuándo dura una pausa con plazo. */
  pauseHoursAfterHuman: number | null;
  now: Date;
};

const HOUR = 3_600_000;
const iso = (date: Date | null) => date?.toISOString() ?? null;

/**
 * Mismo orden de comprobaciones que el agente (agent/schedule.ts onInbound y
 * agent/run.ts claim): si el agente no va a responder, el estado dice por qué.
 * Las cifras (pausa, cupos, horario) vienen de agentAvailability.
 */
export function agentStatus(input: Input): AgentStatus {
  const { chat } = input;
  if (chat.storage === "excluded") return { kind: "excluded" };
  if (chat.optedOutAt || chat.agentState === "opted_out") return { kind: "opted_out" };
  if (chat.agentMode === "off") return { kind: "chat_off" };
  if (!input.agentEnabled) return { kind: "global_off" };
  if (!input.connectionOpen) return { kind: "not_connected" };
  if (chat.identityConflictAt) return { kind: "identity" };
  if (chat.agentState === "escalated") return { kind: "escalated", code: chat.escalationCode };
  if (input.paused) {
    const hours = input.pauseHoursAfterHuman ?? 0;
    const timed = hours > 0 && chat.pausedReason !== "manual" && chat.pausedAt;
    return { kind: "paused", reason: chat.pausedReason, until: timed ? new Date(+chat.pausedAt! + hours * HOUR).toISOString() : null };
  }
  if (!chat.phoneE164) return { kind: "no_phone" };
  if (chat.agentState === "running") return { kind: "running" };
  // Con el límite de respuestas seguidas, el próximo turno pasa el chat al dueño.
  if (input.loop.blocked) return { kind: "loop_limit", until: iso(input.loop.blockedUntil) };
  if (input.dailyBudget !== "ok") return { kind: "no_budget" };
  if (input.hourly.blocked) return { kind: "hourly_limit", until: iso(input.hourly.blockedUntil) };
  if (chat.agentState === "pending") return { kind: "waiting", at: iso(chat.replyDueAt) };
  if (input.outsideHoursUntil) return { kind: "outside_hours", opensAt: input.outsideHoursUntil.toISOString() };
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
