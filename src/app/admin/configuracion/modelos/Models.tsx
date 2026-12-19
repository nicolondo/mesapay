"use client";

import { useCallback, useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Dashboard } from "@/lib/ai/models/admin";
import type { Usage } from "@/lib/ai/models/catalog";
import { formatDate } from "@/lib/format";
import type { Locale } from "@/i18n/config";

type Row = Dashboard["rows"][number];
const colors = {
  active: "bg-emerald-100 text-emerald-900",
  replaced: "bg-amber-100 text-amber-950",
  missing: "bg-red-100 text-red-900",
  incompatible: "bg-red-100 text-red-900",
  unchecked: "bg-op-bg text-op-muted",
  unconfigured: "bg-op-bg text-op-muted",
};
const button = "inline-flex min-h-11 items-center justify-center rounded-full bg-ink px-4 text-sm font-medium text-bone disabled:opacity-50";
const link = "min-h-11 text-sm font-medium underline underline-offset-4 disabled:opacity-50";
const cell = "min-w-0 break-words md:px-3 md:py-4";

export function Models() {
  const t = useTranslations("aiModels");
  const locale = useLocale() as Locale;
  const date = (value: string) => formatDate(value, { locale });
  const [data, setData] = useState<Dashboard>();
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState("");
  const [error, setError] = useState(false);
  const [edit, setEdit] = useState<{ usage: Usage; model: string } | null>(null);

  const load = useCallback((method: "GET" | "POST" | "PATCH", change?: typeof edit, signal?: AbortSignal) => {
    return fetch("/api/admin/ai-models", {
        method, signal,
        ...(change && { headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ usage: change.usage, model: change.model || null }) }),
    }).then(async response => {
      if (!response.ok) throw new Error();
      const result: Dashboard & { failed: boolean } = await response.json();
      if (signal?.aborted) return;
      setData(result);
      setError(result.failed);
      setMessage(result.failed ? t("checkFailed") : method === "GET" ? "" : t(method === "POST" ? "checked" : "saved"));
      setEdit(null);
    }).catch(() => {
      if (signal?.aborted) return;
      setMessage(t(method === "PATCH" ? "saveFailed" : "checkFailed"));
      setError(true);
    }).finally(() => {
      if (!signal?.aborted) setBusy(false);
    });
  }, [t]);

  useEffect(() => {
    const controller = new AbortController();
    void load("GET", null, controller.signal);
    return () => controller.abort();
  }, [load]);

  function submit(method: "POST" | "PATCH") {
    setBusy(true);
    setMessage("");
    void load(method, method === "PATCH" ? edit : null);
  }

  function preference(row: Row) {
    if (edit?.usage === row.usage) return (
      <form onSubmit={e => { e.preventDefault(); submit("PATCH"); }}>
        <select className="min-h-11 w-full rounded-lg border border-op-border bg-op-bg px-2 text-sm"
          aria-label={t("choose", { usage: t(row.usage) })} value={edit.model} disabled={busy}
          onChange={e => setEdit({ usage: row.usage, model: e.target.value })}>
          <option value="">{t("default")}</option>
          {row.available.map(id => <option key={id}>{id}</option>)}
        </select>
        <div className="mt-2 flex flex-wrap gap-3">
          <button className={button} disabled={busy || edit.model === (row.saved ?? "")}>{t("save")}</button>
          <button className={link} type="button" onClick={() => setEdit(null)} disabled={busy}>{t("cancel")}</button>
        </div>
      </form>
    );
    return (
      <>
        <code className="text-xs [overflow-wrap:anywhere]">{row.preferred}</code>
        {row.fixed ? <p className="text-xs text-op-muted">{t("fixed")}</p> :
          (row.available.length > 0 || row.saved) &&
          <button className={link + " ml-3 md:ml-0 md:block"} disabled={busy || !!edit} aria-label={t("choose", { usage: t(row.usage) })}
            onClick={() => setEdit({ usage: row.usage, model: row.saved && row.available.includes(row.saved) ? row.saved : "" })}>
            {t("change")}
          </button>}
      </>
    );
  }

  return (
    <>
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div className="max-w-xl">
          <h1 className="mp-page-title">{t("title")}</h1>
          <p className="mt-2 text-sm text-op-muted">{t("intro")}</p>
        </div>
        <button type="button" className={button} disabled={busy || !!edit} onClick={() => submit("POST")}>
          {t(busy ? "loading" : "check")}
        </button>
      </div>
      {message && <p className={error ? "mb-4 text-sm text-red-800" : "mb-4 text-sm"} role={error ? "alert" : "status"}>{message}</p>}
      {data && <>
        <div className="rounded-2xl border border-op-border bg-op-surface">
          <table className="block w-full table-fixed text-left text-sm md:table" aria-label={t("title")}>
            <thead className="hidden text-xs text-op-muted md:table-header-group">
              <tr>{(["usage", "preferred", "effective", "status", "lastCheck"] as const).map(k =>
                <th key={k} scope="col" className="px-3 py-4 font-medium">{t(k)}</th>)}</tr>
            </thead>
            <tbody className="block md:table-row-group">
              {data.rows.map(row => (
                <tr key={row.usage} className="grid gap-2 border-op-border p-4 align-top not-first:border-t md:table-row md:border-t">
                  <th scope="row" className={cell + " font-semibold"}>{t(row.usage)}</th>
                  <td className={cell + " md:py-1"}>
                    <span className="mr-2 text-xs text-op-muted md:hidden">{t("preferred")}</span>
                    {preference(row)}
                  </td>
                  <td className={cell}>
                    <span className="mr-2 text-xs text-op-muted md:hidden">{t("effective")}</span>
                    <code className="text-xs [overflow-wrap:anywhere]">{row.effective ?? t("none")}</code>
                    {row.newer && <p className="mt-1 text-xs text-op-muted [overflow-wrap:anywhere]">{t("newer")} <code className="inline-block max-w-full">{row.newer}</code></p>}
                  </td>
                  <td className={cell}>
                    <span className={`inline-block rounded-lg px-2 py-1 text-xs font-medium ${colors[row.status]}`}>{t(row.status)}</span>
                    {(row.status === "replaced" || row.status === "incompatible") && row.changedAt && <p className="mt-1 text-xs text-op-muted">{date(row.changedAt)}</p>}
                    {row.status === "incompatible" && <p className="mt-1 text-xs">{t("incompatibleHint")}</p>}
                    {(row.usage === "judge" || row.usage === "whatsapp" || row.usage === "whatsappSummary") && (row.status === "replaced" || row.status === "incompatible") &&
                      <p className="mt-1 text-xs">{t("waWarning")}</p>}
                  </td>
                  <td className={cell + " text-xs text-op-muted"}>
                    <span className="mr-2 md:hidden">{t("lastCheck")}</span>
                    {row.checkedAt ? date(row.checkedAt) : t("none")}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <h2 className="mb-3 mt-8 font-display text-2xl">{t("history")}</h2>
        {!data.events.length && <p className="text-sm text-op-muted">{t("empty")}</p>}
        <ul className="divide-y divide-op-border text-sm">
          {data.events.map(e => (
            <li key={e.id} className="py-3 [overflow-wrap:anywhere]">
              <p>{e.usage === "catalog" ? t("catalogOutage")
                : e.kind === "incompatible" && e.effective ? t("incompatibleEmail", { usage: t(e.usage), preferred: e.preferred, effective: e.effective })
                : e.effective ? t("replacedEmail", { usage: t(e.usage), preferred: e.preferred, effective: e.effective })
                : t("missingEmail", { usage: t(e.usage), preferred: e.preferred })}</p>
              {e.kind === "incompatible" && e.detail && <p className="mt-1 text-xs text-op-muted">{t("incompatibleDetail", { detail: e.detail })}</p>}
              <p className="mt-1 text-xs text-op-muted">{date(e.createdAt)} · {t(e.sentAt ? "sent" : "pending")}</p>
            </li>
          ))}
        </ul>
      </>}
    </>
  );
}
