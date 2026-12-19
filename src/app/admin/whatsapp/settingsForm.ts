// Validación por campo de los ajustes del agente (pura, con pruebas).
// Los límites son los mismos que exige el servidor en panel/settings.ts.
import type { WaEffort } from "@prisma/client";
import { reschedules, salesChanges } from "@/lib/whatsapp/agent/salesConfig";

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

/** Venta proactiva: formulario propio (los mismos límites que el servidor). */
export type SalesForm = {
  enabled: boolean; opening: boolean; halfOpen: boolean;
  /** Días absolutos sin respuesta, de 1 a 3, crecientes. */
  days: string[];
  close: boolean; closeDay: string;
  /** Días ISO: 1 = lunes … 7 = domingo. */
  weekdays: number[];
  ranges: { start: string; end: string }[];
  dailyCap: string; spacingMin: string; spacingMax: string;
};
export type SalesField = "days" | "closeDay" | "weekdays" | "ranges" | "dailyCap" | "spacingMin" | "spacingMax";
export type SalesValue = {
  enabled: boolean; opening: boolean; halfOpen: boolean; days: number[]; close: boolean; closeDay: number;
  windows: { days: number[]; ranges: { start: string; end: string }[] }; dailyCap: number; spacingMin: number; spacingMax: number;
};

const int = (text: string) => /^\d+$/.test(text.trim()) ? Number(text.trim()) : NaN;

export function validateSalesForm(form: SalesForm):
  | { ok: true; value: SalesValue }
  | { ok: false; errors: Partial<Record<SalesField, FieldErrorCode>> } {
  const errors: Partial<Record<SalesField, FieldErrorCode>> = {};
  const days = form.days.map(int);
  if (!days.length) errors.days = "required";
  else if (days.length > 3 || days.some(n => !Number.isInteger(n) || n < 1 || n > 60) || days.some((n, i) => i > 0 && n <= days[i - 1]))
    errors.days = "range";
  const closeDay = int(form.closeDay);
  if (!form.closeDay.trim()) errors.closeDay = "required";
  else if (!Number.isInteger(closeDay) || closeDay > 120 || (days.length && closeDay <= Math.max(...days.filter(Number.isFinite))))
    errors.closeDay = "range";
  if (!form.weekdays.length) errors.weekdays = "required";
  if (!form.ranges.length || form.ranges.length > 2 || form.ranges.some(r => !TIME.test(r.start) || !TIME.test(r.end) || r.start >= r.end))
    errors.ranges = "time";
  const dailyCap = int(form.dailyCap);
  if (!form.dailyCap.trim()) errors.dailyCap = "required";
  else if (!(dailyCap >= 1 && dailyCap <= 50)) errors.dailyCap = "range";
  const spacingMin = int(form.spacingMin), spacingMax = int(form.spacingMax);
  if (!(spacingMin >= 1 && spacingMin <= 60)) errors.spacingMin = form.spacingMin.trim() ? "range" : "required";
  if (!(spacingMax >= 1 && spacingMax <= 60)) errors.spacingMax = form.spacingMax.trim() ? "range" : "required";
  else if (spacingMin > spacingMax) errors.spacingMax = "maxBelowMin";
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: {
    enabled: form.enabled, opening: form.opening, halfOpen: form.halfOpen, days, close: form.close, closeDay,
    windows: { days: [...form.weekdays].sort((a, b) => a - b), ranges: form.ranges }, dailyCap, spacingMin, spacingMax,
  } };
}

/**
 * Qué mandar de la sección de venta y qué confirmar antes, como followUpSave:
 * - sólo si cambió de valor respecto a lo cargado (comparación por valor: el
 *   orden de claves o de tramos no cuenta), con `salesBase` (409 si otra pestaña la cambió);
 * - cambiar el calendario, las franjas o el interruptor cancela los contactos
 *   de venta pendientes: con alguno pendiente, se confirma antes.
 */
export function salesSave(value: SalesValue, stored: SalesValue, pending: number) {
  const changes = salesChanges(stored, value);
  const restart = reschedules(changes);
  return {
    body: changes.length ? { sales: value, salesBase: stored } : {},
    reschedules: restart,
    needsCancelConfirm: restart && pending > 0,
  };
}
