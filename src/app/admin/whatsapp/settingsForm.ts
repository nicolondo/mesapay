// Validación por campo de los ajustes del agente (pura, con pruebas).
// Los límites son los mismos que exige el servidor en panel/settings.ts.

export type SettingsForm = {
  approvedFacts: string;
  debounceSeconds: string;
  maxDebounceSeconds: string;
  pauseHoursAfterHuman: string;
  dailyBudgetRuns: string;
  start: string;
  end: string;
  timeZone: string;
  followUpDays: string;
  followUpNeedsApproval: boolean;
};
export type SettingsField = Exclude<keyof SettingsForm, "followUpNeedsApproval">;
export type FieldErrorCode = "required" | "range" | "tooLong" | "maxBelowMin" | "time" | "sameTimes" | "days";

export type ValidSettings = {
  approvedFacts: string;
  debounceSeconds: number;
  maxDebounceSeconds: number;
  pauseHoursAfterHuman: number | null;
  dailyBudgetRuns: number;
  businessHours: { start: string; end: string; timeZone: string };
  followUpDays: number[];
  followUpNeedsApproval: boolean;
};

const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function integer(value: string, min: number, max: number, optional = false): number | null | FieldErrorCode {
  const text = value.trim();
  if (!text) return optional ? null : "required";
  if (!/^\d+$/.test(text)) return "range";
  const n = Number(text);
  return n < min || n > max ? "range" : n;
}

export function validateSettingsForm(form: SettingsForm):
  | { ok: true; value: ValidSettings }
  | { ok: false; errors: Partial<Record<SettingsField, FieldErrorCode>> } {
  const errors: Partial<Record<SettingsField, FieldErrorCode>> = {};
  const num = (field: SettingsField, min: number, max: number, optional = false) => {
    const result = integer(form[field] as string, min, max, optional);
    if (typeof result === "string") { errors[field] = result; return 0; }
    return result;
  };
  const debounceSeconds = num("debounceSeconds", 5, 120) ?? 0;
  const maxDebounceSeconds = num("maxDebounceSeconds", 5, 600) ?? 0;
  const pauseHoursAfterHuman = num("pauseHoursAfterHuman", 1, 720, true);
  const dailyBudgetRuns = num("dailyBudgetRuns", 0, 10_000) ?? 0;
  if (!errors.debounceSeconds && !errors.maxDebounceSeconds && maxDebounceSeconds < debounceSeconds) errors.maxDebounceSeconds = "maxBelowMin";
  if (form.approvedFacts.length > 8000) errors.approvedFacts = "tooLong";
  if (!TIME.test(form.start)) errors.start = form.start ? "time" : "required";
  if (!TIME.test(form.end)) errors.end = form.end ? "time" : "required";
  if (!errors.start && !errors.end && form.start === form.end) errors.end = "sameTimes";
  if (!form.timeZone) errors.timeZone = "required";
  const parts = form.followUpDays.split(/[,\s]+/).filter(Boolean);
  const followUpDays = parts.map(Number);
  if (parts.length > 5 || parts.some(p => !/^\d+$/.test(p)) || followUpDays.some(d => d < 1 || d > 365) ||
      followUpDays.some((d, i) => i > 0 && d <= followUpDays[i - 1])) errors.followUpDays = "days";
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: {
    approvedFacts: form.approvedFacts, debounceSeconds, maxDebounceSeconds, pauseHoursAfterHuman, dailyBudgetRuns,
    businessHours: { start: form.start, end: form.end, timeZone: form.timeZone }, followUpDays,
    followUpNeedsApproval: form.followUpNeedsApproval,
  } };
}
