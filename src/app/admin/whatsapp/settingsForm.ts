// Validación por campo de los ajustes del agente (pura, con pruebas).
// Los límites son los mismos que exige el servidor en panel/settings.ts.
import type { WaEffort } from "@prisma/client";

/** Igual que SINGLE_LINE en panel/settings.ts (ese módulo usa la base de datos). */
const SINGLE_LINE = /^[^\p{Cc}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069]*$/u;

export type SettingsForm = {
  agentName: string;
  effort: WaEffort;
  maxRunsPerHour: string;
  maxRepliesPerWindow: string;
  loopWindowMinutes: string;
  debounceSeconds: string;
  maxDebounceSeconds: string;
  pauseHoursAfterHuman: string;
  dailyBudgetRuns: string;
  start: string;
  end: string;
  timeZone: string;
  markReadOnReply: boolean;
  approvedFacts: string;
  /** Seguimiento en soporte: apagado = lista vacía al guardar. */
  followUpOn: boolean;
  /** Hasta 3 intervalos en días, como texto de cada campo. */
  followUpDays: string[];
  followUpNeedsApproval: boolean;
  /** Resumen por chat para el agente (apagado por defecto). */
  summariesEnabled: boolean;
  summaryDailyLimit: string;
};
export type SettingsField = Exclude<keyof SettingsForm, "effort" | "markReadOnReply" | "followUpOn" | "followUpNeedsApproval" | "summariesEnabled">;
export type FieldErrorCode = "required" | "range" | "tooLong" | "maxBelowMin" | "time" | "singleLine";

export type ValidSettings = {
  agentName: string | null;
  effort: WaEffort;
  maxRunsPerHour: number;
  maxRepliesPerWindow: number;
  loopWindowMinutes: number;
  debounceSeconds: number;
  maxDebounceSeconds: number;
  pauseHoursAfterHuman: number | null;
  dailyBudgetRuns: number;
  businessHours: { start: string; end: string; timeZone: string };
  markReadOnReply: boolean;
  approvedFacts: string;
  followUpDays: number[];
  followUpNeedsApproval: boolean;
  summariesEnabled: boolean;
  summaryDailyLimit: number;
};

/** Seguimiento: como mucho 3 intervalos de 1 a 365 días (igual que el servidor). */
export const FOLLOW_UP_MAX = 3;
export const FOLLOW_UP_RANGE = [1, 365] as const;

/** ¿Es válido el texto de un intervalo de seguimiento? */
export function validFollowUpDay(text: string) {
  const n = Number(text.trim());
  return /^\d+$/.test(text.trim()) && n >= FOLLOW_UP_RANGE[0] && n <= FOLLOW_UP_RANGE[1];
}

/** Rangos por campo [mínimo, máximo]; el de pausa admite vacío (= hasta reanudar). */
export const LIMITS = {
  maxRunsPerHour: [1, 120], maxRepliesPerWindow: [1, 50], loopWindowMinutes: [1, 1440],
  debounceSeconds: [0, 600], maxDebounceSeconds: [0, 3600], pauseHoursAfterHuman: [0, 720], dailyBudgetRuns: [0, 10_000],
  // Igual que SUMMARY_DAILY_MAX del agente.
  summaryDailyLimit: [0, 1000],
} as const satisfies Partial<Record<SettingsField, readonly [number, number]>>;

const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export function validateSettingsForm(form: SettingsForm):
  | { ok: true; value: ValidSettings }
  | { ok: false; errors: Partial<Record<SettingsField, FieldErrorCode>> } {
  const errors: Partial<Record<SettingsField, FieldErrorCode>> = {};
  const num = (field: keyof typeof LIMITS, optional = false): number | null => {
    const text = form[field].trim();
    if (!text) {
      if (!optional) errors[field] = "required";
      return null;
    }
    const [min, max] = LIMITS[field];
    const n = Number(text);
    if (!/^\d+$/.test(text) || n < min || n > max) { errors[field] = "range"; return null; }
    return n;
  };
  const maxRunsPerHour = num("maxRunsPerHour");
  const maxRepliesPerWindow = num("maxRepliesPerWindow");
  const loopWindowMinutes = num("loopWindowMinutes");
  const debounceSeconds = num("debounceSeconds");
  const maxDebounceSeconds = num("maxDebounceSeconds");
  const pauseHoursAfterHuman = num("pauseHoursAfterHuman", true);
  const dailyBudgetRuns = num("dailyBudgetRuns");
  const summaryDailyLimit = num("summaryDailyLimit");
  if (debounceSeconds !== null && maxDebounceSeconds !== null && maxDebounceSeconds < debounceSeconds) errors.maxDebounceSeconds = "maxBelowMin";
  if (form.agentName.trim().length > 40) errors.agentName = "tooLong";
  else if (!SINGLE_LINE.test(form.agentName)) errors.agentName = "singleLine";
  if (form.approvedFacts.length > 8000) errors.approvedFacts = "tooLong";
  if (!TIME.test(form.start)) errors.start = form.start ? "time" : "required";
  if (!TIME.test(form.end)) errors.end = form.end ? "time" : "required";
  if (!form.timeZone) errors.timeZone = "required";
  if (form.followUpOn) {
    if (!form.followUpDays.length) errors.followUpDays = "required";
    else if (form.followUpDays.length > FOLLOW_UP_MAX || !form.followUpDays.every(validFollowUpDay)) errors.followUpDays = "range";
  }
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: {
    agentName: form.agentName.trim() || null,
    effort: form.effort,
    maxRunsPerHour: maxRunsPerHour!, maxRepliesPerWindow: maxRepliesPerWindow!, loopWindowMinutes: loopWindowMinutes!,
    debounceSeconds: debounceSeconds!, maxDebounceSeconds: maxDebounceSeconds!,
    pauseHoursAfterHuman, dailyBudgetRuns: dailyBudgetRuns!,
    businessHours: { start: form.start, end: form.end, timeZone: form.timeZone },
    markReadOnReply: form.markReadOnReply,
    approvedFacts: form.approvedFacts,
    followUpDays: form.followUpOn ? form.followUpDays.map(text => Number(text.trim())) : [],
    followUpNeedsApproval: form.followUpNeedsApproval,
    summariesEnabled: form.summariesEnabled,
    summaryDailyLimit: summaryDailyLimit!,
  } };
}

/** Lo que el panel cargó de la sección de seguimiento. */
export type FollowUpBase = { days: number[]; needsApproval: boolean };

const sameDays = (a: number[], b: number[]) => a.length === b.length && a.every((day, i) => day === b[i]);

/**
 * Qué mandar de la sección de seguimiento y qué confirmar antes:
 * - sólo los campos que el dueño cambió respecto a lo cargado, con `followUpBase`
 *   (el servidor responde 409 si lo guardado ya es otro: otra pestaña);
 * - apagado siempre queda «con aprobación»;
 * - pasar a «encendido y sin aprobación» desde otro estado pide confirmación;
 * - cambiar las esperas cancela los seguimientos pendientes (lo hace el agente).
 */
export function followUpSave(value: Pick<ValidSettings, "followUpDays" | "followUpNeedsApproval">, base: FollowUpBase) {
  const days = value.followUpDays;
  const needsApproval = days.length ? value.followUpNeedsApproval : true;
  const daysChanged = !sameDays(days, base.days);
  const approvalChanged = needsApproval !== base.needsApproval;
  const autoBefore = base.days.length > 0 && !base.needsApproval;
  const autoAfter = days.length > 0 && !needsApproval;
  return {
    body: daysChanged || approvalChanged ? {
      ...(daysChanged ? { followUpDays: days } : {}),
      ...(approvalChanged ? { followUpNeedsApproval: needsApproval } : {}),
      followUpBase: base,
    } : {},
    needsAutoConfirm: autoAfter && !autoBefore,
    daysChanged,
  };
}
