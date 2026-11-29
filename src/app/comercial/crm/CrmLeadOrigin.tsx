"use client";

import { useTranslations } from "next-intl";
import { dataSources, leadOrigin, leadOrigins, parseLeadOrigin, type LeadOrigin, type LeadProvenance } from "@/lib/crm/leadOrigin";

export function LeadOriginBadge({ lead }: { lead: LeadProvenance }) {
  const t = useTranslations("crm.origin");
  const origin = t(leadOrigin(lead));
  const label = t("badgeLabel", { origin });
  return (
    <span role="img" aria-label={label} title={label}
      className="inline-flex rounded-full border border-op-border bg-op-bg px-2 py-0.5 text-xs text-op-text">
      {origin}
    </span>
  );
}

export function OriginFilter({ value, onChange }: { value?: LeadOrigin; onChange: (value?: LeadOrigin) => void }) {
  const t = useTranslations("crm.origin");
  return (
    <label className="inline-flex max-w-full items-center gap-2 text-sm text-op-muted">
      {t("label")}
      <select className="min-h-[44px] rounded-xl border border-op-border bg-op-bg px-3 text-op-text"
        value={value ?? ""} onChange={event => onChange(parseLeadOrigin(event.target.value))}>
        <option value="">{t("all")}</option>
        {leadOrigins.map(origin => <option key={origin} value={origin}>{t(origin)}</option>)}
      </select>
    </label>
  );
}

export function DataSourceSelect({ value, onChange }: {
  value: LeadProvenance["dataSource"];
  onChange: (value: LeadProvenance["dataSource"]) => void;
}) {
  const t = useTranslations("crm.dataSource");
  return (
    <label className="block space-y-1 text-sm">
      <span>{t("label")}</span>
      <select className="w-full min-h-[44px] rounded-xl border border-op-border bg-op-bg px-3" value={value}
        onChange={event => onChange(event.target.value as LeadProvenance["dataSource"])}>
        {dataSources.map(source => <option key={source} value={source}>{t(source)}</option>)}
      </select>
    </label>
  );
}

// Called only by browser event handlers and the existing fetch callbacks.
export function setOriginParam(origin?: LeadOrigin) {
  const url = new URL(window.location.href);
  if (origin) url.searchParams.set("origin", origin);
  else url.searchParams.delete("origin");
  window.history.replaceState(null, "", url);
}

export function originQueryParams() {
  const origin = parseLeadOrigin(new URL(window.location.href).searchParams.get("origin"));
  return new URLSearchParams(origin ? { origin } : {});
}
