"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { api, errorCode, type AgentSettings } from "./client";

const DAYS = [1, 2, 3, 4, 5, 6, 0] as const;
type Form = Omit<AgentSettings, "approvedFactsVersion" | "agentAvailable" | "followUpDays" | "pauseHoursAfterHuman"> & {
  followUpDays: string;
  pauseHoursAfterHuman: string;
};

function toForm(settings: AgentSettings): Form {
  return {
    ...settings,
    followUpDays: settings.followUpDays.join(", "),
    pauseHoursAfterHuman: settings.pauseHoursAfterHuman?.toString() ?? "",
  };
}

export function SettingsPanel() {
  const t = useTranslations("adminWhatsapp");
  const [settings, setSettings] = useState<AgentSettings | null>(null);
  const [form, setForm] = useState<Form | null>(null);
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
  const set = <K extends keyof Form>(key: K, value: Form[K]) => { setForm(current => current && { ...current, [key]: value }); setSaved(false); };
  const hours = form.businessHours;

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!form) return;
    const followUpDays = form.followUpDays.split(/[,\s]+/).filter(Boolean).map(Number);
    if (followUpDays.some(n => !Number.isInteger(n))) { setError(t("settings.followUpInvalid")); return; }
    setSaving(true); setError(null); setSaved(false);
    try {
      const value = await api<AgentSettings>("settings", { method: "PUT", body: {
        approvedFacts: form.approvedFacts,
        debounceSeconds: form.debounceSeconds,
        maxDebounceSeconds: form.maxDebounceSeconds,
        pauseHoursAfterHuman: form.pauseHoursAfterHuman.trim() ? Number(form.pauseHoursAfterHuman) : null,
        businessHours: form.businessHours,
        followUpDays,
        dailyBudgetRuns: form.dailyBudgetRuns,
        followUpNeedsApproval: form.followUpNeedsApproval,
        agentEnabled: false,
      } });
      setSettings(value); setForm(toForm(value)); setSaved(true);
    } catch (e) {
      setError(t(`errors.${errorCode(e)}`));
    } finally {
      setSaving(false);
    }
  }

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
        <textarea id="wa-facts" className="wa-input w-full" rows={7} maxLength={8000} aria-describedby="wa-facts-help"
          value={form.approvedFacts} onChange={e => set("approvedFacts", e.target.value)} />
        <p className="text-xs text-op-muted">{t("settings.factsVersion", { version: settings.approvedFactsVersion })}</p>
      </section>

      <section className="wa-card wa-grid">
        <NumberField id="wa-debounce" label={t("settings.debounce")} help={t("settings.debounceHelp")} min={5} max={120}
          value={form.debounceSeconds} onChange={v => set("debounceSeconds", v)} />
        <NumberField id="wa-max-debounce" label={t("settings.maxDebounce")} help={t("settings.maxDebounceHelp")} min={5} max={600}
          value={form.maxDebounceSeconds} onChange={v => set("maxDebounceSeconds", v)} />
        <div className="wa-field">
          <label htmlFor="wa-pause">{t("settings.pause")}</label>
          <input id="wa-pause" className="wa-input" inputMode="numeric" value={form.pauseHoursAfterHuman}
            placeholder={t("settings.pausePlaceholder")} aria-describedby="wa-pause-help"
            onChange={e => set("pauseHoursAfterHuman", e.target.value.replace(/\D/g, ""))} />
          <p id="wa-pause-help">{t("settings.pauseHelp")}</p>
        </div>
        <NumberField id="wa-budget" label={t("settings.budget")} help={t("settings.budgetHelp")} min={0} max={10000}
          value={form.dailyBudgetRuns} onChange={v => set("dailyBudgetRuns", v)} />
      </section>

      <section className="wa-card space-y-3" aria-labelledby="wa-hours-title">
        <h3 id="wa-hours-title" className="font-medium">{t("settings.hours")}</h3>
        <label className="wa-check-label">
          <input type="checkbox" className="wa-check" checked={hours === null}
            onChange={e => set("businessHours", e.target.checked ? null : { days: [1, 2, 3, 4, 5], from: "08:00", to: "18:00" })} />
          <span>{t("settings.hoursAlways")}</span>
        </label>
        {hours && (
          <>
            <fieldset className="wa-days">
              <legend className="sr-only">{t("settings.hoursDays")}</legend>
              {DAYS.map(day => (
                <label key={day} className={hours.days.includes(day) ? "is-active" : undefined}>
                  <input type="checkbox" checked={hours.days.includes(day)}
                    onChange={e => set("businessHours", { ...hours, days: e.target.checked ? [...hours.days, day].sort() : hours.days.filter(d => d !== day) })} />
                  <span>{t(`days.${day}`)}</span>
                </label>
              ))}
            </fieldset>
            <div className="flex flex-wrap gap-3">
              <div className="wa-field">
                <label htmlFor="wa-from">{t("settings.from")}</label>
                <input id="wa-from" type="time" className="wa-input" value={hours.from} onChange={e => set("businessHours", { ...hours, from: e.target.value })} />
              </div>
              <div className="wa-field">
                <label htmlFor="wa-to">{t("settings.to")}</label>
                <input id="wa-to" type="time" className="wa-input" value={hours.to} onChange={e => set("businessHours", { ...hours, to: e.target.value })} />
              </div>
            </div>
            <p className="text-xs text-op-muted">{t("settings.hoursZone")}</p>
          </>
        )}
      </section>

      <section className="wa-card space-y-3" aria-labelledby="wa-followup-title">
        <h3 id="wa-followup-title" className="font-medium">{t("settings.followUp")}</h3>
        <div className="wa-field">
          <label htmlFor="wa-followup-days">{t("settings.followUpDays")}</label>
          <input id="wa-followup-days" className="wa-input" inputMode="numeric" value={form.followUpDays}
            placeholder={t("settings.followUpPlaceholder")} aria-describedby="wa-followup-help"
            onChange={e => set("followUpDays", e.target.value)} />
          <p id="wa-followup-help">{t("settings.followUpHelp")}</p>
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

function NumberField({ id, label, help, min, max, value, onChange }: {
  id: string; label: string; help: string; min: number; max: number; value: number; onChange: (value: number) => void;
}) {
  return (
    <div className="wa-field">
      <label htmlFor={id}>{label}</label>
      <input id={id} type="number" className="wa-input" min={min} max={max} step={1} value={value} aria-describedby={`${id}-help`}
        onChange={e => onChange(Number(e.target.value))} />
      <p id={`${id}-help`}>{help}</p>
    </div>
  );
}
