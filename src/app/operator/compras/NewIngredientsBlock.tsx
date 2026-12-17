"use client";

// «N insumos nuevos por crear»: las líneas de la factura que crearían un
// insumo sin parecidos que decidir una a una. Nada se crea en silencio: se
// revisan el nombre limpio y la unidad y se confirman juntas con un solo
// botón; cualquiera se puede corregir («Buscar un insumo existente»). Si una
// línea tiene insumos del «mismo tipo de producto», se ven aquí para elegirlos.
// Dos líneas nuevas que parecen el mismo insumo («Limon tahiti» y «Limon
// taiti») piden decidir «uno solo o dos» antes de crear; una fila con un aviso
// pendiente no sale con el botón.
import { useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import type { MeasureKind } from "@/lib/erp/units";
import type { IngredientCandidate, PreparedCatalog } from "@/lib/erp/ingredientCandidates";
import type { InvoiceReviewLine } from "@/lib/erp/invoiceReviewLine";
import { chooseInvoiceIngredient } from "@/lib/erp/invoiceReviewAlias";
import {
  acknowledgeDistinct,
  chooseCandidate,
  inNewBlock,
  markDistinctLines,
  newBlockReady,
  newNameWarnings,
  sameAsLine,
  similarNewLines,
} from "@/lib/erp/invoiceReviewDecision";
import { inputCls, type IngredientRef } from "./shared";
import { ArchivedBadge, CandidateFacts, unitSymbols } from "./SimilarIngredientsNotice";
import { searchIngredients } from "./InvoiceLineDecision";

type Props = {
  lines: InvoiceReviewLine[];
  catalog: PreparedCatalog | null;
  ingredients: IngredientRef[] | null;
  onChange: (key: number, changes: Partial<InvoiceReviewLine>) => void;
  /** «Crear estos N insumos». */
  onConfirm: (keys: number[]) => void;
  onRestore: (candidate: IngredientCandidate) => Promise<boolean>;
};

export function NewIngredientsBlock({ lines, catalog, ingredients, onChange, onConfirm, onRestore }: Props) {
  const t = useTranslations("opErp");
  const rows = lines.filter(inNewBlock);
  const ready = useMemo(() => newBlockReady(lines, catalog), [lines, catalog]);
  const rowKeys = new Set(rows.map((l) => l.key));
  const byKey = new Map(lines.map((l) => [l.key, l]));
  const pairs = similarNewLines(lines).filter((p) => rowKeys.has(p.a) || rowKeys.has(p.b));
  if (rows.length === 0) return null;
  const waiting = rows.length - ready.length;
  return (
    <section data-testid="new-ingredients-block" aria-labelledby="new-ingredients-title"
      className="scroll-mt-28 rounded-2xl border border-op-info/35 bg-op-info/[0.05] p-3 sm:p-4 space-y-3">
      <div>
        <h3 id="new-ingredients-title" className="text-sm font-medium">{t("invNewBlockTitle", { count: rows.length })}</h3>
        <p className="text-[11px] text-op-muted">{t("invNewBlockHint")}</p>
      </div>
      {pairs.map((p) => {
        const a = byKey.get(p.a);
        const b = byKey.get(p.b);
        if (!a || !b) return null;
        return (
          <div key={`${p.a}-${p.b}`} role="alert" data-testid="new-ingredients-pair"
            className="rounded-xl border border-terracotta/40 bg-terracotta/[0.06] p-2.5 space-y-2">
            <p className="text-xs font-medium text-terracotta">{t(p.exactName ? "invNewPairExactName" : "invNewPairTitle")}</p>
            <ul className="text-sm space-y-0.5">
              {[a, b].map((l) => (
                <li key={l.key} className="break-words">
                  «{l.ingredientName.trim()}» <span className="font-mono text-[10px] text-op-muted">{unitSymbols(l.measureKind)}</span>
                </li>
              ))}
            </ul>
            <span className="flex flex-wrap gap-1.5">
              <button type="button" className="mp-btn mp-btn--secondary mp-btn--sm" onClick={() => onChange(b.key, sameAsLine(b, a))}>
                {t("invNewPairOne")}
              </button>
              {/* Con el mismo nombre exacto no pueden ser dos: se renombra una. */}
              {!p.exactName && (
                <button type="button" className="mp-btn mp-btn--secondary mp-btn--sm" onClick={() => onChange(b.key, markDistinctLines(b, a.key))}>
                  {t("invNewPairTwo")}
                </button>
              )}
            </span>
          </div>
        );
      })}
      <ul className="space-y-2">
        {rows.map((l) => (
          <NewRow key={l.key} line={l} catalog={catalog} ingredients={ingredients}
            onChange={(changes) => onChange(l.key, changes)} onRestore={onRestore} />
        ))}
      </ul>
      {waiting > 0 && ready.length > 0 && (
        <p className="text-[11px] text-op-muted">{t("invNewBlockWaiting", { count: waiting })}</p>
      )}
      <button type="button" data-testid="new-ingredients-create" disabled={ready.length === 0}
        onClick={() => onConfirm(ready.map((l) => l.key))}
        className="mp-btn mp-btn--primary w-full sm:w-auto">
        {t("invNewBlockCreate", { count: ready.length })}
      </button>
    </section>
  );
}

function NewRow({ line: l, catalog, ingredients, onChange, onRestore }: {
  line: InvoiceReviewLine;
  catalog: PreparedCatalog | null;
  ingredients: IngredientRef[] | null;
  onChange: (changes: Partial<InvoiceReviewLine>) => void;
  onRestore: (candidate: IngredientCandidate) => Promise<boolean>;
}) {
  const t = useTranslations("opErp");
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [restoreFailed, setRestoreFailed] = useState(false);
  const warnings = useMemo(() => newNameWarnings(l, catalog), [l, catalog]);
  const sameKind = (l.candidates ?? []).filter((c) => !warnings.some((w) => w.id === c.id));
  const results = useMemo(() => searchIngredients(query, ingredients, catalog), [query, ingredients, catalog]);
  const aiBacks = (id: string) => l.aiSuggestion?.ingredientId === id
    && (l.aiSuggestion.verdict === "same" || l.aiSuggestion.verdict === "same_other_presentation");

  async function use(candidate: IngredientCandidate) {
    if (!candidate.active) {
      if (!window.confirm(t("simRestoreConfirm", { name: candidate.name }))) return;
      setRestoreFailed(false);
      if (!(await onRestore(candidate))) {
        setRestoreFailed(true);
        return;
      }
    }
    onChange(chooseCandidate(l, candidate));
  }

  return (
    <li data-testid="new-ingredient-row" className="rounded-xl border border-op-border bg-op-surface p-2.5 space-y-2">
      {l.sourceDescription && (
        <p className="text-[11px] text-op-muted break-words">{t("invDecideSource", { text: l.sourceDescription })}</p>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_10rem] gap-2">
        <input type="text" value={l.ingredientName} maxLength={120} className={inputCls}
          aria-label={t("invDecideNewName")} placeholder={t("invDecideNewName")}
          onChange={(e) => onChange({ ingredientName: e.target.value, aliasUnavailable: false })} />
        <select value={l.measureKind} aria-label={t("invReviewMeasureKind")} className={inputCls}
          onChange={(e) => onChange(chooseInvoiceIngredient(l, { id: null, name: l.ingredientName, measureKind: e.target.value as MeasureKind }))}>
          <option value="mass">{t("invReviewMeasureMass")}</option>
          <option value="volume">{t("invReviewMeasureVolume")}</option>
          <option value="count">{t("invReviewMeasureCount")}</option>
        </select>
      </div>
      {warnings.length > 0 && (
        <div role="alert" className="space-y-1.5">
          <p className="text-xs font-medium text-terracotta">{t("invDecideNameWarning")}</p>
          {warnings.map((c) => (
            <div key={c.id} className="flex flex-col sm:flex-row sm:items-center gap-2 rounded-lg border border-op-border p-2">
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-1.5 text-sm font-medium break-words">{c.name}{!c.active && <ArchivedBadge />}</span>
                <CandidateFacts candidate={c} context="name" />
              </span>
              <span className="flex flex-wrap gap-1.5">
                <button type="button" className="mp-btn mp-btn--secondary mp-btn--sm" onClick={() => void use(c)}>
                  {c.active ? t("simUseThis") : t("simRestoreUse")}
                </button>
                <button type="button" className="mp-btn mp-btn--secondary mp-btn--sm" onClick={() => onChange(acknowledgeDistinct(l, [c.id]))}>
                  {t("invDecideDistinct")}
                </button>
              </span>
            </div>
          ))}
        </div>
      )}
      {sameKind.length > 0 && (
        <div className="space-y-1">
          <p className="text-[11px] text-op-muted">{t("invNewBlockSameKind")}</p>
          <ul className="flex flex-wrap gap-1.5">
            {sameKind.map((c) => (
              <li key={c.id}>
                <button type="button" onClick={() => void use(c)} title={t("simUseThis")}
                  className="min-h-[36px] px-2.5 rounded-full border border-op-border bg-op-bg text-xs text-left hover:border-op-text/40 inline-flex items-center gap-1.5">
                  <span className="break-words">{c.name}</span>
                  <span className="font-mono text-[10px] text-op-muted">{unitSymbols(c.measureKind)}</span>
                  {!c.active && <ArchivedBadge />}
                  {aiBacks(c.id) && (
                    <span className="px-1.5 h-5 inline-flex items-center rounded-full text-[10px] font-medium bg-op-info/12 text-op-info whitespace-nowrap">
                      {t("invDecideAiChip")}
                    </span>
                  )}
                </button>
              </li>
            ))}
          </ul>
          {l.aiSuggestion?.reason && sameKind.some((c) => aiBacks(c.id)) && (
            <p className="text-[11px] leading-snug text-op-info">{l.aiSuggestion.reason}</p>
          )}
        </div>
      )}
      {restoreFailed && <p role="alert" className="text-xs text-danger">{t("simRestoreFailed")}</p>}
      {searching && (
        <div>
          <input type="search" value={query} autoFocus onChange={(e) => setQuery(e.target.value)}
            placeholder={t("ingredientSearchPlaceholder")} aria-label={t("ingredientSearchPlaceholder")}
            disabled={ingredients === null} className={inputCls} />
          {query.trim() && (
            <div className="mt-1 rounded-lg border border-op-border bg-op-surface overflow-hidden max-h-48 overflow-y-auto">
              {results.length === 0 ? (
                <p className="px-3 py-2 text-xs text-op-muted">{t("noIngredientMatches")}</p>
              ) : results.map((i) => (
                <button key={i.id} type="button" onClick={() => onChange(chooseCandidate(l, i))}
                  className="w-full min-h-[44px] px-3 py-1.5 text-left text-sm hover:bg-op-bg border-b border-op-border last:border-b-0">
                  <span>{i.name}</span>
                  <span className="font-mono text-[10px] text-op-muted ml-2">{unitSymbols(i.measureKind)}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      <button type="button" className="text-[11px] font-medium text-op-muted hover:text-ink min-h-[32px]"
        onClick={() => { setSearching((value) => !value); setQuery(""); }}>
        {searching ? t("cancel") : t("invNewBlockSearch")}
      </button>
    </li>
  );
}
