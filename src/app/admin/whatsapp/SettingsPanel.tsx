"use client";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { formatDate } from "@/lib/format";
import type { Locale } from "@/i18n/config";
import type { WaEffort } from "@prisma/client";
import { ApiError, api, errorCode, type AgentSettings, type AgentUsage } from "./client";
import { ConfirmDialog } from "./ConfirmDialog";
import { FOLLOW_UP_MAX, followUpSave, validateSettingsForm, validFollowUpDay, type FollowUpBase, type SettingsField, type SettingsForm } from "./settingsForm";

// Zonas horarias ofrecidas, con su nombre legible en el catálogo (el
// servidor acepta cualquier zona IANA válida).
const ZONE_KEYS: Record<string, string> = {
  "America/Bogota": "bogota", "America/Mexico_City": "mexicoCity", "America/Lima": "lima", "America/Guayaquil": "guayaquil",
  "America/Panama": "panama", "America/Santiago": "santiago", "America/Argentina/Buenos_Aires": "buenosAires",
  "America/Sao_Paulo": "saoPaulo", "America/New_York": "newYork", "Europe/Madrid": "madrid", UTC: "utc",
};
const ZONES = Object.keys(ZONE_KEYS);
const EFFORTS: WaEffort[] = ["low", "medium", "high", "xhigh", "max"];

const FIELD_ORDER: SettingsField[] = [
  "agentName", "approvedFacts", "start", "end", "timeZone", "debounceSeconds", "maxDebounceSeconds", "pauseHoursAfterHuman",
  "maxRunsPerHour", "maxRepliesPerWindow", "loopWindowMinutes", "dailyBudgetRuns", "summaryDailyLimit", "followUpDays",
];
// Primer intervalo que se propone al encender el seguimiento.
const DEFAULT_FOLLOW_UP_DAY = "3";
const inputId = (field: SettingsField) => `wa-${field}`;

/** Total de audios e imágenes guardados frente al techo de almacenamiento. */
type MediaStorage = { usedBytes: number; limitBytes: number; full: boolean };
type Loaded = AgentSettings & { usage: AgentUsage; media?: MediaStorage };
type ErrorKey = SettingsField | "followUpNeedsApproval" | "followUpBase";
type SaveFlags = { auto: boolean; cancel: boolean };

/**
 * Aviso de la sección de seguimiento según el estado que da el agente.
 * Exhaustivo a propósito: un estado nuevo hace fallar tsc hasta decidir
 * qué ve el dueño. «install» (problema de instalación) no ofrece reanudar.
 */
function followUpNotice(status: AgentSettings["followUpApi"]): "stopped" | "install" | null {
  switch (status) {
    case "ok": return null;
    case "api_4xx": return "stopped";
    case "missing_trigger": return "install";
    default: {
      const unhandled: never = status;
      return unhandled;
    }
  }
}

function toForm(s: AgentSettings): SettingsForm {
  return {
    agentName: s.agentName ?? "",
    effort: s.effort,
    maxRunsPerHour: String(s.maxRunsPerHour),
    maxRepliesPerWindow: String(s.maxRepliesPerWindow),
    loopWindowMinutes: String(s.loopWindowMinutes),
    debounceSeconds: String(s.debounceSeconds),
    maxDebounceSeconds: String(s.maxDebounceSeconds),
    pauseHoursAfterHuman: s.pauseHoursAfterHuman?.toString() ?? "",
    dailyBudgetRuns: String(s.dailyBudgetRuns),
    start: s.businessHours.start,
    end: s.businessHours.end,
    timeZone: s.businessHours.timeZone,
    markReadOnReply: s.markReadOnReply,
    approvedFacts: s.approvedFacts,
    followUpOn: s.followUpDays.length > 0,
    followUpDays: s.followUpDays.length ? s.followUpDays.map(String) : [DEFAULT_FOLLOW_UP_DAY],
    followUpNeedsApproval: s.followUpNeedsApproval,
    summariesEnabled: s.summariesEnabled,
    summaryDailyLimit: String(s.summaryDailyLimit),
  };
}

export function SettingsPanel({ connectionOpen, onOpenConnection }: { connectionOpen: boolean; onOpenConnection: () => void }) {
  const t = useTranslations("adminWhatsapp");
  const locale = useLocale();
  // Nombre legible de una zona: el del catálogo o, si no está, el de Intl.
  const zoneName = (zone: string) => ZONE_KEYS[zone]
    ? t(`settings.zones.${ZONE_KEYS[zone]}`)
    : new Intl.DateTimeFormat(locale, { timeZone: zone, timeZoneName: "longGeneric" }).formatToParts(new Date())
      .find(part => part.type === "timeZoneName")?.value ?? zone;
  const [settings, setSettings] = useState<Loaded | null>(null);
  const [form, setForm] = useState<SettingsForm | null>(null);
  const [errors, setErrors] = useState<Partial<Record<ErrorKey, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [confirmOn, setConfirmOn] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  // Diálogos de confirmación: envío automático (desde la casilla o al guardar) y
  // cancelación de seguimientos pendientes (al guardar otras esperas o al reanudar).
  const [confirm, setConfirm] = useState<null | { kind: "auto-checkbox" } | { kind: "auto-save" | "cancel-save"; flags: SaveFlags } | { kind: "cancel-resume" }>(null);
  // El dueño ya confirmó el envío automático en este formulario (casilla o guardado).
  const [autoConfirmed, setAutoConfirmed] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [resumeNotice, setResumeNotice] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    api<Loaded>("settings")
      .then(value => { if (active) { setSettings(value); setForm(toForm(value)); } })
      .catch(e => { if (active) setError(t(`errors.${errorCode(e)}`)); });
    return () => { active = false; };
  }, [t]);

  if (!form || !settings) {
    return error ? <p role="alert" className="wa-inline-error">{error}</p> : <p className="wa-empty" role="status">{t("loading")}</p>;
  }
  const set = <K extends keyof SettingsForm>(key: K, value: SettingsForm[K]) => {
    setForm(current => current && { ...current, [key]: value });
    setErrors(current => ({ ...current, [key]: undefined }));
    setSaved(false);
  };
  const described = (field: ErrorKey, help?: string) =>
    [help, errors[field] ? `wa-err-${field}` : undefined].filter(Boolean).join(" ") || undefined;
  const errorText = (field: ErrorKey) =>
    errors[field] ? <p id={`wa-err-${field}`} className="wa-field-error" role="alert">{errors[field]}</p> : null;
  const base: FollowUpBase = { days: settings.followUpDays, needsApproval: settings.followUpNeedsApproval };
  // El campo exacto que enfocar: el intervalo inválido, la casilla de aprobación o, plegada, el interruptor.
  const focusTarget = (field: ErrorKey, current: SettingsForm) => {
    if (field === "followUpDays") {
      if (!current.followUpOn) return "wa-followUpOn";
      const index = Math.max(0, current.followUpDays.findIndex(day => !validFollowUpDay(day)));
      return index === 0 ? inputId("followUpDays") : `${inputId("followUpDays")}-${index}`;
    }
    if (field === "followUpNeedsApproval") return current.followUpOn ? "wa-followUpNeedsApproval" : "wa-followUpOn";
    if (field === "followUpBase") return "wa-followup-title";
    return inputId(field);
  };

  function save(event: React.FormEvent) {
    event.preventDefault();
    void attemptSave({ auto: autoConfirmed, cancel: false });
  }

  async function attemptSave(flags: SaveFlags) {
    if (!form || !settings) return;
    const result = validateSettingsForm(form);
    if (!result.ok) {
      setErrors(Object.fromEntries(Object.entries(result.errors).map(([k, code]) => [k, t(`settings.errors.${code}`)])));
      setError(t("settings.fixErrors"));
      // El foco va al primer campo con error (en el orden de la pantalla), al intervalo exacto.
      const first = FIELD_ORDER.find(field => field in result.errors);
      if (first) requestAnimationFrame(() => document.getElementById(focusTarget(first, form))?.focus());
      return;
    }
    const { followUpDays, followUpNeedsApproval, ...core } = result.value;
    const plan = followUpSave({ followUpDays, followUpNeedsApproval }, base);
    // Antes de guardar: confirmar el envío automático y, si hay, la cancelación de lo pendiente.
    if (plan.needsAutoConfirm && !flags.auto) { setConfirm({ kind: "auto-save", flags }); return; }
    if (plan.daysChanged && settings.pendingFollowUps > 0 && !flags.cancel) { setConfirm({ kind: "cancel-save", flags }); return; }
    setSaving(true); setError(null); setSaved(false); setErrors({});
    try {
      const body = { ...core, ...plan.body, ...(plan.needsAutoConfirm ? { confirmAutoSend: true } : {}) };
      const value = await api<AgentSettings>("settings", { method: "PUT", body });
      setSettings(current => current && { ...current, ...value });
      setForm(toForm(value));
      setAutoConfirmed(false);
      setSaved(true);
    } catch (e) {
      const code = errorCode(e);
      setError(t(`errors.${code}`));
      // Cada error en su campo, visible aunque la sección esté plegada.
      const fields: ErrorKey[] = code === "settings_conflict" ? ["followUpBase"]
        : e instanceof ApiError && e.fields?.length ? e.fields.map(f => (f === "businessHours" ? "start" : f) as ErrorKey) : [];
      if (fields.length) {
        setErrors(Object.fromEntries(fields.map(f => [f, f === "followUpBase" ? t("errors.settings_conflict") : t("settings.errors.rejected")])));
        requestAnimationFrame(() => document.getElementById(focusTarget(fields[0], form))?.focus());
      }
    } finally {
      setSaving(false);
    }
  }

  // Reanudar los seguimientos detenidos por el servicio de IA (acción aparte de Guardar).
  async function resumeFollowUps() {
    setResuming(true); setResumeNotice(null);
    try {
      const value = await api<AgentSettings>("settings/follow-up", { method: "POST", body: { action: "resume" } });
      setSettings(current => current && { ...current, followUpApi: value.followUpApi, followUpBlockedAt: value.followUpBlockedAt, pendingFollowUps: value.pendingFollowUps });
      setResumeNotice(t("settings.followUp.resumed"));
    } catch (e) {
      setResumeNotice(t(`errors.${errorCode(e)}`));
    } finally {
      setResuming(false);
    }
  }

  async function switchAgent(enabled: boolean) {
    setSwitching(true); setSwitchError(null);
    try {
      const value = await api<AgentSettings>("agent", { method: "POST", body: enabled ? { enabled, confirm: true } : { enabled } });
      setSettings(current => current && { ...current, agentEnabled: value.agentEnabled });
      setConfirmOn(false);
    } catch (e) {
      setSwitchError(t(`errors.${errorCode(e)}`));
    } finally {
      setSwitching(false);
    }
  }

  const NumberInput = (field: keyof typeof form & SettingsField, label: string, help: string, placeholder?: string) => (
    <div className="wa-field">
      <label htmlFor={inputId(field)}>{label}</label>
      <input id={inputId(field)} className="wa-input" inputMode="numeric" value={form[field] as string} placeholder={placeholder}
        aria-invalid={!!errors[field]} aria-describedby={described(field, `${inputId(field)}-help`)}
        onChange={e => set(field, e.target.value.replace(/[^\d]/g, "") as never)} />
      {errorText(field)}
      <p id={`${inputId(field)}-help`}>{help}</p>
    </div>
  );

  return (
    <form className="wa-settings" onSubmit={save} noValidate>
      <div>
        <h2 className="font-display text-2xl">{t("settings.title")}</h2>
        <p className="mt-1 text-sm text-op-muted">{t("settings.lead")}</p>
      </div>

      <section className="wa-card wa-agent-switch" aria-labelledby="wa-agent-title">
        <div className="min-w-0">
          <h3 id="wa-agent-title" className="font-medium">{t("settings.agentTitle")}</h3>
          <p className="mt-1 text-sm text-op-muted" id="wa-agent-help">
            {settings.agentEnabled ? t("settings.agentOnHelp") : t("settings.agentOffHelp")}
          </p>
          {/* Con el diálogo abierto, el error se muestra sólo dentro de él. */}
          {switchError && !confirmOn && <p role="alert" className="mt-2 text-sm text-red-700">{switchError}</p>}
        </div>
        <div className="wa-agent-switch-actions">
          <span className={`wa-state ${settings.agentEnabled ? "wa-state--ok" : "wa-state--muted"}`} role="status">
            {t(settings.agentEnabled ? "settings.agentOn" : "settings.agentOff")}
          </span>
          {settings.agentEnabled
            ? <button type="button" className="mp-btn mp-btn--secondary" disabled={switching} onClick={() => void switchAgent(false)}>{switching ? t("working") : t("settings.turnOff")}</button>
            : <button type="button" className="mp-btn mp-btn--primary" disabled={switching} onClick={() => { setSwitchError(null); setConfirmOn(true); }}>{t("settings.turnOn")}</button>}
        </div>
      </section>

      <section className="wa-card" aria-labelledby="wa-usage-title">
        <h3 id="wa-usage-title" className="font-medium">{t("settings.usageTitle")}</h3>
        <dl className="wa-usage">
          {(["today", "week"] as const).map(range => (
            <div key={range}>
              <dt>{t(`settings.usage.${range}`)}</dt>
              <dd>{t("settings.usage.replies", { count: settings.usage[range].replies })}</dd>
              <dd>{t("settings.usage.escalations", { count: settings.usage[range].escalations })}</dd>
            </div>
          ))}
        </dl>
      </section>

      {settings.media?.full && (
        <p className="wa-banner wa-banner--warn rounded-xl" role="status">
          {t("settings.mediaFull", { limit: gigabytes(settings.media!.limitBytes, locale) })}
        </p>
      )}

      <section className="wa-card space-y-4" aria-labelledby="wa-voice-title">
        <h3 id="wa-voice-title" className="font-medium">{t("settings.voiceTitle")}</h3>
        <div className="wa-field">
          <label htmlFor={inputId("agentName")}>{t("settings.agentName")}</label>
          <input id={inputId("agentName")} className="wa-input" maxLength={40} value={form.agentName} placeholder={t("settings.agentNamePlaceholder")}
            aria-invalid={!!errors.agentName} aria-describedby={described("agentName", "wa-agentName-help")} onChange={e => set("agentName", e.target.value)} />
          {errorText("agentName")}
          <p id="wa-agentName-help">{t("settings.agentNameHelp")}</p>
        </div>
        <fieldset className="wa-field">
          <legend className="font-medium">{t("settings.effort")}</legend>
          <p className="text-sm text-op-muted">{t("settings.effortHelp")}</p>
          <div className="wa-effort">
            {EFFORTS.map(level => (
              <label key={level} className={form.effort === level ? "is-active" : undefined}>
                <input type="radio" name="wa-effort" value={level} checked={form.effort === level} onChange={() => set("effort", level)} />
                <span className="font-medium">{t(`settings.efforts.${level}.title`)}</span>
                <span className="text-xs text-op-muted">{t(`settings.efforts.${level}.body`)}</span>
              </label>
            ))}
          </div>
        </fieldset>
      </section>

      <section className="wa-card space-y-2">
        <label htmlFor={inputId("approvedFacts")} className="font-medium">{t("settings.facts")}</label>
        <p className="text-sm text-op-muted" id="wa-facts-help">{t("settings.factsHelp")}</p>
        <textarea id={inputId("approvedFacts")} className="wa-input w-full" rows={6} maxLength={8000}
          aria-describedby={described("approvedFacts", "wa-facts-help")} aria-invalid={!!errors.approvedFacts}
          value={form.approvedFacts} onChange={e => set("approvedFacts", e.target.value)} />
        {errorText("approvedFacts")}
        <p className="text-xs text-op-muted">{t("settings.factsVersion", { version: settings.approvedFactsVersion })}</p>
      </section>

      <section className="wa-card space-y-3" aria-labelledby="wa-hours-title">
        <div>
          <h3 id="wa-hours-title" className="font-medium">{t("settings.hours")}</h3>
          <p className="mt-1 text-sm text-op-muted">{t("settings.hoursHelp")}</p>
        </div>
        <div className="wa-grid">
          <div className="wa-field">
            <label htmlFor={inputId("start")}>{t("settings.from")}</label>
            <input id={inputId("start")} type="time" className="wa-input" value={form.start} aria-invalid={!!errors.start}
              aria-describedby={described("start")} onChange={e => set("start", e.target.value)} />
            {errorText("start")}
          </div>
          <div className="wa-field">
            <label htmlFor={inputId("end")}>{t("settings.to")}</label>
            <input id={inputId("end")} type="time" className="wa-input" value={form.end} aria-invalid={!!errors.end}
              aria-describedby={described("end")} onChange={e => set("end", e.target.value)} />
            {errorText("end")}
          </div>
          <div className="wa-field">
            <label htmlFor={inputId("timeZone")}>{t("settings.timeZone")}</label>
            <select id={inputId("timeZone")} className="wa-input" value={form.timeZone} aria-invalid={!!errors.timeZone}
              aria-describedby={described("timeZone")} onChange={e => set("timeZone", e.target.value)}>
              {(ZONES.includes(form.timeZone) ? ZONES : [form.timeZone, ...ZONES]).map(zone => <option key={zone} value={zone}>{zoneName(zone)}</option>)}
            </select>
            {errorText("timeZone")}
          </div>
        </div>
      </section>

      <section className="wa-card space-y-3" aria-labelledby="wa-timing-title">
        <div>
          <h3 id="wa-timing-title" className="font-medium">{t("settings.timingTitle")}</h3>
          <p className="mt-1 text-sm text-op-muted">{t("settings.timingHelp")}</p>
        </div>
        <div className="wa-grid">
          {NumberInput("debounceSeconds", t("settings.debounce"), t("settings.debounceHelp"))}
          {NumberInput("maxDebounceSeconds", t("settings.maxDebounce"), t("settings.maxDebounceHelp"))}
          {NumberInput("pauseHoursAfterHuman", t("settings.pause"), t("settings.pauseHelp"), t("settings.pausePlaceholder"))}
        </div>
      </section>

      <section className="wa-card space-y-3" aria-labelledby="wa-limits-title">
        <div>
          <h3 id="wa-limits-title" className="font-medium">{t("settings.limitsTitle")}</h3>
          <p className="mt-1 text-sm text-op-muted">{t("settings.limitsHelp")}</p>
        </div>
        <div className="wa-grid">
          {NumberInput("dailyBudgetRuns", t("settings.budget"), t("settings.budgetHelp"))}
          {NumberInput("maxRunsPerHour", t("settings.perHour"), t("settings.perHourHelp"))}
          {NumberInput("maxRepliesPerWindow", t("settings.loopReplies"), t("settings.loopRepliesHelp"))}
          {NumberInput("loopWindowMinutes", t("settings.loopWindow"), t("settings.loopWindowHelp"))}
        </div>
      </section>

      <section className="wa-card space-y-2">
        <label className="wa-check-label">
          <input type="checkbox" className="wa-check" checked={form.markReadOnReply} aria-describedby="wa-read-help"
            onChange={e => set("markReadOnReply", e.target.checked)} />
          <span className="font-medium">{t("settings.markRead")}</span>
        </label>
        <p id="wa-read-help" className="text-sm text-op-muted">{t("settings.markReadHelp")}</p>
      </section>

      <section className="wa-card space-y-3" aria-labelledby="wa-summaries-title">
        <div>
          <h3 id="wa-summaries-title" className="font-medium">{t("settings.summaries.title")}</h3>
          <p className="mt-1 text-sm text-op-muted" id="wa-summaries-help">{t("settings.summaries.help")}</p>
        </div>
        <label className="wa-check-label">
          <input id="wa-summariesEnabled" type="checkbox" className="wa-check" checked={form.summariesEnabled}
            aria-describedby="wa-summaries-help wa-summaries-note" onChange={e => set("summariesEnabled", e.target.checked)} />
          <span>{t("settings.summaries.toggle")}</span>
        </label>
        <p id="wa-summaries-note" className="text-sm text-op-muted">{t("settings.summaries.offNote")}</p>
        <div className="wa-grid">
          {NumberInput("summaryDailyLimit", t("settings.summaries.limit"), t("settings.summaries.limitHelp"))}
        </div>
        {settings.summariesEnabled && settings.summaryTriggers === "missing" && (
          <div className="wa-banner wa-banner--warn wa-followup-stopped" role="status">
            <p>{t("settings.summaries.installIssue")}</p>
          </div>
        )}
        {settings.summariesEnabled && (
          <p className="text-xs text-op-muted" role="status">{t("settings.summaries.today", { count: settings.summariesToday })}</p>
        )}
      </section>

      <section className="wa-card space-y-3" aria-labelledby="wa-followup-title">
        <div>
          <h3 id="wa-followup-title" className="font-medium" tabIndex={-1}>{t("settings.followUp.title")}</h3>
          <p className="mt-1 text-sm text-op-muted" id="wa-followup-help">{t("settings.followUp.help")}</p>
        </div>
        {followUpNotice(settings.followUpApi) === "stopped" && (
          <div className="wa-banner wa-banner--warn wa-followup-stopped" role="status">
            <p>{t("settings.followUp.stopped", {
              date: settings.followUpBlockedAt ? formatDate(settings.followUpBlockedAt, { locale: locale as Locale, dateStyle: "medium", timeStyle: "short" }) : "—",
            })}</p>
            <button type="button" className="mp-btn mp-btn--sm mp-btn--secondary" disabled={resuming} aria-busy={resuming}
              onClick={() => settings.pendingFollowUps > 0 ? setConfirm({ kind: "cancel-resume" }) : void resumeFollowUps()}>
              {resuming ? t("working") : t("settings.followUp.resume")}
            </button>
          </div>
        )}
        {followUpNotice(settings.followUpApi) === "install" && (
          <div className="wa-banner wa-banner--warn wa-followup-stopped" role="status">
            <p>{t("settings.followUp.installIssue")}</p>
          </div>
        )}
        {resumeNotice && <p role="status" className="text-sm text-op-muted">{resumeNotice}</p>}
        {/* Otra pestaña cambió esta sección: siempre visible, aunque esté plegada. */}
        {errorText("followUpBase")}
        <label className="wa-check-label">
          <input id="wa-followUpOn" type="checkbox" className="wa-check" checked={form.followUpOn}
            aria-describedby={described("followUpNeedsApproval", "wa-followup-help")}
            onChange={e => set("followUpOn", e.target.checked)} />
          <span>{t("settings.followUp.toggle")}</span>
        </label>
        {!form.followUpOn && <>{errorText("followUpDays")}{errorText("followUpNeedsApproval")}</>}
        {form.followUpOn && (
          <>
            <fieldset className="wa-followup-days" aria-describedby={described("followUpDays", "wa-followup-days-help")}>
              <legend className="text-sm font-medium">{t("settings.followUp.daysLabel")}</legend>
              <p id="wa-followup-days-help" className="text-xs text-op-muted">{t("settings.followUp.daysHelp")}</p>
              <ol className="wa-followup-list">
                {form.followUpDays.map((value, index) => {
                  const id = index === 0 ? inputId("followUpDays") : `${inputId("followUpDays")}-${index}`;
                  return (
                    <li key={index} className="wa-followup-day">
                      {/* Una línea legible en móvil: «Tras [3] días» y «Quitar» a la derecha. */}
                      <label htmlFor={id} className="wa-followup-after">{t("settings.followUp.after")}</label>
                      <input id={id} className="wa-input" inputMode="numeric" value={value}
                        aria-label={t("settings.followUp.dayLabel", { n: index + 1 })}
                        aria-invalid={!!errors.followUpDays && !validFollowUpDay(value)}
                        onChange={e => set("followUpDays", form.followUpDays.map((d, i) => i === index ? e.target.value.replace(/[^\d]/g, "") : d))} />
                      <span className="text-sm text-op-muted" aria-hidden="true">{t("settings.followUp.daysShort")}</span>
                      {form.followUpDays.length > 1 && (
                        <button type="button" className="mp-btn mp-btn--sm mp-btn--ghost wa-followup-remove"
                          aria-label={t("settings.followUp.removeLabel", { n: index + 1 })}
                          onClick={() => set("followUpDays", form.followUpDays.filter((_, i) => i !== index))}>
                          {t("settings.followUp.remove")}
                        </button>
                      )}
                    </li>
                  );
                })}
              </ol>
              {form.followUpDays.length < FOLLOW_UP_MAX && (
                <button type="button" className="mp-btn mp-btn--sm mp-btn--secondary"
                  onClick={() => set("followUpDays", [...form.followUpDays, form.followUpDays.at(-1) ?? DEFAULT_FOLLOW_UP_DAY])}>
                  {t("settings.followUp.add")}
                </button>
              )}
              {errorText("followUpDays")}
            </fieldset>
            <label className="wa-check-label">
              <input id="wa-followUpNeedsApproval" type="checkbox" className="wa-check" checked={form.followUpNeedsApproval}
                aria-describedby={described("followUpNeedsApproval", "wa-followup-approval-help")}
                onChange={e => e.target.checked ? set("followUpNeedsApproval", true) : setConfirm({ kind: "auto-checkbox" })} />
              <span>{t("settings.followUp.approval")}</span>
            </label>
            {errorText("followUpNeedsApproval")}
            <p id="wa-followup-approval-help" className="text-sm text-op-muted">
              {form.followUpNeedsApproval ? t("settings.followUp.approvalOnHelp") : t("settings.followUp.approvalOffHelp")}
            </p>
          </>
        )}
      </section>

      <div className="wa-settings-actions">
        {error && <p role="alert" className="wa-inline-error">{error}</p>}
        {saved && <p role="status" className="wa-notice-ok">{t("settings.saved")}</p>}
        <button type="submit" className="mp-btn mp-btn--primary" disabled={saving} aria-busy={saving}>{saving ? t("working") : t("settings.save")}</button>
      </div>

      {(confirm?.kind === "auto-checkbox" || confirm?.kind === "auto-save") && (
        <ConfirmDialog
          title={t("settings.followUp.autoSendTitle")}
          body={t("settings.followUp.autoSendBody")}
          confirmLabel={t("settings.followUp.autoSendConfirm")}
          danger
          onConfirm={() => {
            const current = confirm;
            setConfirm(null); setAutoConfirmed(true);
            if (current.kind === "auto-checkbox") set("followUpNeedsApproval", false);
            else void attemptSave({ ...current.flags, auto: true });
          }}
          onClose={() => setConfirm(null)}
        />
      )}
      {(confirm?.kind === "cancel-save" || confirm?.kind === "cancel-resume") && (
        <ConfirmDialog
          title={t("settings.followUp.cancelTitle")}
          body={t(confirm.kind === "cancel-save" ? "settings.followUp.cancelSaveBody" : "settings.followUp.cancelResumeBody", { count: settings.pendingFollowUps })}
          confirmLabel={t("settings.followUp.cancelConfirm")}
          danger
          onConfirm={() => {
            const current = confirm;
            setConfirm(null);
            if (current.kind === "cancel-save") void attemptSave({ ...current.flags, cancel: true });
            else void resumeFollowUps();
          }}
          onClose={() => setConfirm(null)}
        />
      )}

      {confirmOn && (
        <ConfirmDialog
          title={t("settings.turnOnTitle")}
          body={connectionOpen
            ? t("settings.turnOnBody", { hours: settings.businessHours.start === settings.businessHours.end
              ? t("settings.turnOnAnyTime")
              : t("settings.turnOnHours", { start: settings.businessHours.start, end: settings.businessHours.end, zone: zoneName(settings.businessHours.timeZone) }) })
            : t("errors.not_connected")}
          confirmLabel={connectionOpen ? t("settings.turnOnConfirm") : t("settings.openConnection")}
          busy={switching} error={switchError}
          onConfirm={connectionOpen ? () => void switchAgent(true) : () => { setConfirmOn(false); onOpenConnection(); }}
          onClose={() => setConfirmOn(false)}
        />
      )}
    </form>
  );
}

function gigabytes(bytes: number, locale: string) {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(bytes / 1024 ** 3);
}
