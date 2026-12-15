"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { ApiError, api, errorCode, type AgentSettings } from "./client";
import { validateSettingsForm, type SettingsField, type SettingsForm } from "./settingsForm";

// Zonas horarias ofrecidas (el servidor acepta cualquier zona IANA válida).
const ZONES = [
  "America/Bogota", "America/Mexico_City", "America/Lima", "America/Guayaquil", "America/Panama",
  "America/Santiago", "America/Argentina/Buenos_Aires", "America/Sao_Paulo", "America/New_York", "Europe/Madrid", "UTC",
];

const FIELD_ORDER: SettingsField[] = [
  "approvedFacts", "debounceSeconds", "maxDebounceSeconds", "pauseHoursAfterHuman", "dailyBudgetRuns", "start", "end", "timeZone", "followUpDays",
];
const FIELD_INPUT: Record<SettingsField, string> = {
  approvedFacts: "wa-facts", debounceSeconds: "wa-debounceSeconds", maxDebounceSeconds: "wa-maxDebounceSeconds",
  pauseHoursAfterHuman: "wa-pauseHoursAfterHuman", dailyBudgetRuns: "wa-dailyBudgetRuns", start: "wa-start", end: "wa-end",
  timeZone: "wa-zone", followUpDays: "wa-followup-days",
};

function toForm(settings: AgentSettings): SettingsForm {
  return {
    approvedFacts: settings.approvedFacts,
    debounceSeconds: String(settings.debounceSeconds),
    maxDebounceSeconds: String(settings.maxDebounceSeconds),
    pauseHoursAfterHuman: settings.pauseHoursAfterHuman?.toString() ?? "",
    dailyBudgetRuns: String(settings.dailyBudgetRuns),
    start: settings.businessHours.start,
    end: settings.businessHours.end,
    timeZone: settings.businessHours.timeZone,
    followUpDays: settings.followUpDays.join(", "),
    followUpNeedsApproval: settings.followUpNeedsApproval,
  };
}

export function SettingsPanel() {
  const t = useTranslations("adminWhatsapp");
  const [settings, setSettings] = useState<AgentSettings | null>(null);
  const [form, setForm] = useState<SettingsForm | null>(null);
  const [errors, setErrors] = useState<Partial<Record<SettingsField, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let active = true;
    api<AgentSettings>("settings")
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
  const fieldError = (field: SettingsField) => errors[field] ? `wa-err-${field}` : undefined;

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!form) return;
    const result = validateSettingsForm(form);
    if (!result.ok) {
      setErrors(Object.fromEntries(Object.entries(result.errors).map(([k, code]) => [k, t(`settings.errors.${code}`)])));
      setError(t("settings.fixErrors"));
      // El foco va al primer campo con error (en el orden de la pantalla).
      const first = FIELD_ORDER.find(field => field in result.errors);
      if (first) requestAnimationFrame(() => document.getElementById(FIELD_INPUT[first])?.focus());
      return;
    }
    setSaving(true); setError(null); setSaved(false); setErrors({});
    try {
      const value = await api<AgentSettings>("settings", { method: "PUT", body: { ...result.value, agentEnabled: false } });
      setSettings(value); setForm(toForm(value)); setSaved(true);
    } catch (e) {
      setError(t(`errors.${errorCode(e)}`));
      // El servidor también marca qué campos rechazó.
      if (e instanceof ApiError && e.fields?.length) {
        setErrors(Object.fromEntries(e.fields.map(f => [f === "businessHours" ? "start" : f, t("settings.errors.rejected")])));
      }
    } finally {
      setSaving(false);
    }
  }

  const errorText = (field: SettingsField) =>
    errors[field] ? <p id={`wa-err-${field}`} className="wa-field-error" role="alert">{errors[field]}</p> : null;

  return (
    <form className="wa-settings" onSubmit={save} noValidate>
      <div>
        <h2 className="font-display text-2xl">{t("settings.title")}</h2>
        <p className="mt-1 text-sm text-op-muted">{t("settings.lead")}</p>
      </div>

      <section className="wa-card wa-agent-switch" aria-labelledby="wa-agent-title">
        <div className="min-w-0">
          <h3 id="wa-agent-title" className="font-medium">{t("settings.agentTitle")}</h3>
          <p className="mt-1 text-sm text-op-muted" id="wa-agent-help">{settings.agentAvailable ? t("settings.agentHelp") : t("settings.agentUnavailable")}</p>
        </div>
        <label className="wa-switch">
          <input type="checkbox" role="switch" checked={settings.agentEnabled} disabled aria-describedby="wa-agent-help" onChange={() => {}} />
          <span className="sr-only">{t("settings.agentTitle")}</span>
        </label>
      </section>

      <section className="wa-card space-y-2">
        <label htmlFor="wa-facts" className="font-medium">{t("settings.facts")}</label>
        <p className="text-sm text-op-muted" id="wa-facts-help">{t("settings.factsHelp")}</p>
        <textarea id="wa-facts" className="wa-input w-full" rows={7} maxLength={8000} aria-describedby={`wa-facts-help ${fieldError("approvedFacts") ?? ""}`}
          aria-invalid={!!errors.approvedFacts} value={form.approvedFacts} onChange={e => set("approvedFacts", e.target.value)} />
        {errorText("approvedFacts")}
        <p className="text-xs text-op-muted">{t("settings.factsVersion", { version: settings.approvedFactsVersion })}</p>
      </section>

      <section className="wa-card wa-grid">
        <NumberField id="debounceSeconds" label={t("settings.debounce")} help={t("settings.debounceHelp")} value={form.debounceSeconds}
          error={errors.debounceSeconds} onChange={v => set("debounceSeconds", v)} />
        <NumberField id="maxDebounceSeconds" label={t("settings.maxDebounce")} help={t("settings.maxDebounceHelp")} value={form.maxDebounceSeconds}
          error={errors.maxDebounceSeconds} onChange={v => set("maxDebounceSeconds", v)} />
        <NumberField id="pauseHoursAfterHuman" label={t("settings.pause")} help={t("settings.pauseHelp")} value={form.pauseHoursAfterHuman}
          placeholder={t("settings.pausePlaceholder")} error={errors.pauseHoursAfterHuman} onChange={v => set("pauseHoursAfterHuman", v)} />
        <NumberField id="dailyBudgetRuns" label={t("settings.budget")} help={t("settings.budgetHelp")} value={form.dailyBudgetRuns}
          error={errors.dailyBudgetRuns} onChange={v => set("dailyBudgetRuns", v)} />
      </section>

      <section className="wa-card space-y-3" aria-labelledby="wa-hours-title">
        <div>
          <h3 id="wa-hours-title" className="font-medium">{t("settings.hours")}</h3>
          <p className="mt-1 text-sm text-op-muted">{t("settings.hoursHelp")}</p>
        </div>
        <div className="wa-grid">
          <div className="wa-field">
            <label htmlFor="wa-start">{t("settings.from")}</label>
            <input id="wa-start" type="time" className="wa-input" value={form.start} aria-invalid={!!errors.start}
              aria-describedby={fieldError("start")} onChange={e => set("start", e.target.value)} />
            {errorText("start")}
          </div>
          <div className="wa-field">
            <label htmlFor="wa-end">{t("settings.to")}</label>
            <input id="wa-end" type="time" className="wa-input" value={form.end} aria-invalid={!!errors.end}
              aria-describedby={fieldError("end")} onChange={e => set("end", e.target.value)} />
            {errorText("end")}
          </div>
          <div className="wa-field">
            <label htmlFor="wa-zone">{t("settings.timeZone")}</label>
            <select id="wa-zone" className="wa-input" value={form.timeZone} aria-invalid={!!errors.timeZone}
              aria-describedby={fieldError("timeZone")} onChange={e => set("timeZone", e.target.value)}>
              {(ZONES.includes(form.timeZone) ? ZONES : [form.timeZone, ...ZONES]).map(zone => <option key={zone} value={zone}>{zone}</option>)}
            </select>
            {errorText("timeZone")}
          </div>
        </div>
      </section>

      <section className="wa-card space-y-3" aria-labelledby="wa-followup-title">
        <h3 id="wa-followup-title" className="font-medium">{t("settings.followUp")}</h3>
        <div className="wa-field">
          <label htmlFor="wa-followup-days">{t("settings.followUpDays")}</label>
          <input id="wa-followup-days" className="wa-input" inputMode="numeric" value={form.followUpDays}
            placeholder={t("settings.followUpPlaceholder")} aria-invalid={!!errors.followUpDays}
            aria-describedby={`wa-followup-help ${fieldError("followUpDays") ?? ""}`}
            onChange={e => set("followUpDays", e.target.value)} />
          <p id="wa-followup-help">{t("settings.followUpHelp")}</p>
          {errorText("followUpDays")}
        </div>
        <label className="wa-check-label">
          <input type="checkbox" className="wa-check" checked={form.followUpNeedsApproval} onChange={e => set("followUpNeedsApproval", e.target.checked)} />
          <span>{t("settings.followUpApproval")}</span>
        </label>
      </section>

      <div className="wa-settings-actions">
        {error && <p role="alert" className="wa-inline-error">{error}</p>}
        {saved && <p role="status" className="wa-notice-ok">{t("settings.saved")}</p>}
        <button type="submit" className="mp-btn mp-btn--primary" disabled={saving} aria-busy={saving}>{saving ? t("working") : t("settings.save")}</button>
      </div>
    </form>
  );
}

function NumberField({ id, label, help, value, placeholder, error, onChange }: {
  id: SettingsField; label: string; help: string; value: string; placeholder?: string; error?: string; onChange: (value: string) => void;
}) {
  return (
    <div className="wa-field">
      <label htmlFor={`wa-${id}`}>{label}</label>
      <input id={`wa-${id}`} className="wa-input" inputMode="numeric" value={value} placeholder={placeholder}
        aria-invalid={!!error} aria-describedby={`wa-${id}-help${error ? ` wa-err-${id}` : ""}`}
        onChange={e => onChange(e.target.value.replace(/[^\d]/g, ""))} />
      {error && <p id={`wa-err-${id}`} className="wa-field-error" role="alert">{error}</p>}
      <p id={`wa-${id}-help`}>{help}</p>
    </div>
  );
}
