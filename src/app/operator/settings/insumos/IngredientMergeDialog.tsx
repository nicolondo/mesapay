"use client";

import { useMemo, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { AppDialog } from "@/components/ui/AppDialog";
import { scrollDialogBodyScroll, scrollDialogShell, scrollDialogStickyHeaderOpP4Wrap } from "@/components/ui/scrollDialogStickyHeader";
import type { Locale } from "@/i18n/config";
import { formatDate, formatMoney, numberFormatter } from "@/lib/format";
import { findIngredientCandidates } from "@/lib/erp/ingredientCandidates";
import type { MergeBlockDetails, MergePreview } from "@/lib/erp/ingredientMerge";
import { ingredientMatchesSearch } from "@/lib/erp/ingredientSearch";
import { referencePriceUnit } from "@/lib/erp/ingredientPrice";
import type { Ingredient } from "./types";

export function IngredientMergeDialog({ source, items, currency, onClose }: {
  source: Ingredient;
  items: Ingredient[];
  currency: string;
  onClose: (done: boolean) => void;
}) {
  const t = useTranslations("opIngredientMerge");
  const tErp = useTranslations("opErp");
  const locale = useLocale() as Locale;
  const [query, setQuery] = useState("");
  const [preview, setPreview] = useState<MergePreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState<MergeBlockDetails | string>("");
  const title = useRef<HTMLHeadingElement>(null);
  const pending = useRef(false);

  const ranked = useMemo(() => {
    const choices = items.filter((i) => i.id !== source.id && i.active && i.measureKind === source.measureKind);
    const { candidates } = findIngredientCandidates(source.name, choices);
    const rank = new Map(candidates.map((c, i) => [c.id, i]));
    return choices.sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity)
      || a.name.localeCompare(b.name, locale));
  }, [items, source, locale]);
  const matches = ranked.filter((i) => ingredientMatchesSearch(i, query));
  // A specific search should also explain why a known item cannot be
  // chosen. Keep the initial suggestions and all compatible hits first.
  const otherUnits = query.trim() ? items.filter((i) =>
    i.active && i.measureKind !== source.measureKind && ingredientMatchesSearch(i, query)) : [];

  async function request(targetId: string, confirmation?: MergePreview) {
    if (pending.current || (confirmation && !checked)) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/operator/ingredients/${source.id}/merge`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(confirmation
          ? { action: "confirm", targetId, irreversible: true, token: confirmation.token }
          : { action: "preview", targetId }),
      });
      const data = await res.json();
      if (!res.ok || (confirmation ? !data.ok : !data.preview)) {
        const code = String(data.error);
        setError(data.details?.kind === code ? data.details : t.has(`errors_${code}`) ? t(`errors_${code}`) : t("errors_failed"));
        if (res.status === 409 || res.status === 404) setPreview(null);
      } else if (confirmation) setDone(true);
      else setPreview(data.preview);
    } catch {
      setError(t("errors_failed"));
    } finally {
      pending.current = false;
      setBusy(false);
      setChecked(false);
      title.current?.focus();
    }
  }

  const unit = referencePriceUnit(preview?.source.measureKind ?? source.measureKind);
  const qty = (n: number, suffix = unit) => `${numberFormatter(locale, { maximumFractionDigits: 3 }).format(n / 1000)} ${suffix}`;
  const moved = preview ? Object.entries(preview.moved).filter(([, n]) => n > 0) : [];
  const money = (n: number) => (n < 0 ? "−" : "") + formatMoney(Math.abs(n), { locale, currency });
  const { qtyBase = 0, totalValueCents = 0 } = preview?.result ?? {};
  const avg = qtyBase > 0 && totalValueCents >= 0
    ? `${formatMoney(Math.round((totalValueCents / qtyBase) * 1000), { currency, locale, fractionDigits: 2 })}/${unit}`
    : t("noCost");
  function blockMessage(details: MergeBlockDetails) {
    if (details.kind === "tax") return (
      <>
        <p>{t("errors_tax")}</p>
        <ul className="mt-1 text-xs font-medium">
          {details.purchases.map((p) => <li key={p.number}>{t("taxPurchase", {
            number: String(p.number).padStart(4, "0"), date: formatDate(p.createdAt, { locale, timeStyle: undefined }),
          })}</li>)}
        </ul>
      </>
    );
    const suffix = referencePriceUnit(details.measureKind);
    if (details.kind === "pack") {
      const pack = (p: typeof details.source) => `${p.label} (${qty(p.contentQty, suffix).replace(" ", "\u00a0")})`;
      return (
        <>
          <p>{t("packDetail", { supplier: details.supplierName, source: pack(details.source), target: pack(details.target) })} {t("errors_pack")}</p>
          {details.canViewSuppliers && (
            <a className="mt-1 inline-flex min-h-11 items-center font-medium underline" href="/operator/settings/proveedores" target="_blank" rel="noreferrer">
              {t("suppliers")}
            </a>
          )}
        </>
      );
    }
    const difference = [
      details.qtyDiffBase && qty(details.qtyDiffBase, suffix),
      details.valueDiffCents && formatMoney(details.valueDiffCents, { locale, currency, fractionDigits: "auto" }),
    ].filter(Boolean).join(" · ");
    return <p>{t("ledgerDetail", { name: details.name, difference })} {t("errors_ledger")}</p>;
  }

  const close = () => { if (!pending.current) onClose(done); };
  const heading = t(done ? "done" : preview ? "review" : "title");
  return (
    <AppDialog label={heading} onClose={close} dismissOnBackdrop={false}
      className="m-auto w-[min(36rem,calc(100vw-1.5rem))] max-w-none overflow-hidden rounded-2xl">
      <div className={`${scrollDialogShell} max-h-[88dvh] text-sm [overflow-wrap:anywhere]`}>
        <header className={scrollDialogStickyHeaderOpP4Wrap}>
          <h2 tabIndex={-1} ref={title} className="min-w-0 flex-1 self-center font-display text-2xl leading-tight outline-none">{heading}</h2>
          <button type="button" disabled={busy} aria-label={t("close")} className="size-11 rounded-xl text-lg" onClick={close}>{"✕"}</button>
        </header>
        <div className={`${scrollDialogBodyScroll} space-y-3 overscroll-contain p-4`} key={done ? "done" : preview ? "review" : "select"}>
          {error && <div role="alert" className="rounded-xl border border-danger px-3 py-2 text-danger">
            {typeof error === "string" ? error : blockMessage(error)}
          </div>}
          {!preview ? (
            <>
              <p>{t("choose", { source: source.name })}</p>
              <input type="search" className="w-full rounded-xl border border-op-border bg-op-bg px-3 py-3 text-base"
                value={query} aria-label={t("search")} placeholder={t("search")} disabled={busy}
                onChange={(e) => { setQuery(e.target.value); setError(""); }} />
              <p role="status" className="text-xs text-op-muted">{t(busy ? "loading" : matches.length || otherUnits.length ? "hint" : "empty")}</p>
              <div className="max-h-[45dvh] divide-y divide-op-border overflow-y-auto overscroll-contain">
                {matches.map((i) => (
                  <button key={i.id} type="button" disabled={busy} onClick={() => void request(i.id)}
                    className="flex min-h-12 w-full items-center justify-between gap-3 px-2 py-2 text-left hover:bg-op-bg focus-visible:outline-offset-[-2px]">
                    <span className="font-medium">{i.name}</span>
                    <span className="shrink-0 text-op-muted">{referencePriceUnit(i.measureKind)}</span>
                  </button>
                ))}
                {otherUnits.map((i) => (
                  <button key={i.id} type="button" disabled
                    className="flex min-h-12 w-full cursor-not-allowed flex-wrap items-center justify-between gap-x-3 gap-y-1 px-2 py-2 text-left text-op-muted">
                    <span className="font-medium">{i.name}</span>
                    <span className="text-xs">{t("otherUnit", { unit: referencePriceUnit(i.measureKind) })}</span>
                  </button>
                ))}
              </div>
            </>
          ) : (
            <>
              {done && <p role="status">{t("success", { source: preview.source.name, target: preview.target.name })}</p>}
              <div className="space-y-2 rounded-xl border border-op-border bg-op-bg p-3">
                <p className="text-xs font-semibold text-op-muted">{t("location", { name: preview.location })}</p>
                {!done && [preview.source, preview.target].map((row, index) => (
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3" key={row.id}>
                    <span className="min-w-0 grow basis-1/2"><span className="text-op-muted">{t(index ? "keep" : "remove")} </span>{row.name}</span>
                    <span className="whitespace-nowrap tabular-nums">{qty(row.qtyBase)}</span>
                  </div>
                ))}
                <div className="flex flex-wrap justify-between gap-x-2 border-t border-op-border pt-2 font-semibold">
                  <span className="min-w-0 grow basis-1/2"><span className="text-op-muted">{t("resultLabel")} </span>{preview.target.name}</span>
                  <span className="whitespace-nowrap tabular-nums">{qty(qtyBase)}</span>
                </div>
                <div className="flex flex-wrap justify-between gap-x-2">
                  <span>{t("average")}</span>
                  <span className="whitespace-nowrap tabular-nums">{avg}</span>
                </div>
                <div className="flex flex-wrap justify-between gap-x-2">
                  <span>{t("value")}</span>
                  <span className="whitespace-nowrap tabular-nums">{money(totalValueCents)}</span>
                </div>
              </div>
              {moved.length > 0 && (
                <>
                  <h3 className="font-semibold">{t(done ? "moved" : "move", { source: preview.source.name })}</h3>
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs">
                    {moved.map(([key, n]) => (
                      <div key={key} className="flex items-baseline justify-between gap-1">
                        <dt className="text-op-muted">{t(`counts_${key}`)}</dt>
                        <dd className="font-semibold tabular-nums">{n}</dd>
                      </div>
                    ))}
                  </dl>
                </>
              )}
              <p className="text-xs text-op-muted">{t("alias", { name: preview.source.name })}</p>
              {!done && (
                <>
                  {Object.entries(preview.warnings).map(([key, show]) => show && (
                    <p key={key} className="text-xs">{key === "category" ? t("warnings_category", {
                      source: preview.source.category || tErp("noCategory"),
                      target: preview.target.category || tErp("noCategory"),
                    }) : t(`warnings_${key}`)}</p>
                  ))}
                  <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-xl border border-op-border px-3 py-2 font-medium">
                    <input type="checkbox" className="size-5 shrink-0" checked={checked} disabled={busy} onChange={(e) => setChecked(e.target.checked)} />
                    <span>{t("irreversible")}</span>
                  </label>
                </>
              )}
            </>
          )}
        </div>
        {preview && (
          <footer className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-op-border p-3">
            {done ? <button type="button" onClick={close} className="mp-btn mp-btn--primary">{t("finish")}</button> : (
              <>
                <button type="button" className="mp-btn mp-btn--secondary" disabled={busy}
                  onClick={() => { setPreview(null); setError(""); setChecked(false); title.current?.focus(); }}>{t("back")}</button>
                <button type="button" className="mp-btn mp-btn--danger-solid" disabled={busy || !checked}
                  onClick={() => void request(preview.target.id, preview)}>{t(busy ? "saving" : "confirm")}</button>
              </>
            )}
          </footer>
        )}
      </div>
    </AppDialog>
  );
}
