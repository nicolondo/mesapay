"use client";

// Panel de una línea de factura «por decidir»: el insumo que dice la factura
// se parece a uno o más del catálogo. Se ve SIN abrir «Detalles» (no se puede
// confirmar mientras quede uno). La persona elige un candidato, busca otro o
// dice «Es un insumo nuevo» (con nombre limpio editable, que vuelve a avisar
// si se parece a otro). Lo usan la tabla de escritorio y las filas compactas.
import { useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import type { MeasureKind } from "@/lib/erp/units";
import type { IngredientCandidate, PreparedCatalog } from "@/lib/erp/ingredientCandidates";
import type { InvoiceReviewLine } from "@/lib/erp/invoiceReviewLine";
import {
  acknowledgeDistinct,
  inNewBlock,
  chooseCandidate,
  confirmNewIngredient,
  newNameWarnings,
  reopenDecision,
} from "@/lib/erp/invoiceReviewDecision";
import { chooseInvoiceIngredient } from "@/lib/erp/invoiceReviewAlias";
import { cleanIngredientName, findIngredientCandidates, VISIBLE_CANDIDATES } from "@/lib/erp/ingredientCandidates";
import { inputCls, NameField, type IngredientRef } from "./shared";
import { ArchivedBadge, CandidateFacts, unitSymbols } from "./SimilarIngredientsNotice";

type Props = {
  line: InvoiceReviewLine;
  catalog: PreparedCatalog | null;
  /** Insumos activos para «Buscar otro». */
  ingredients: IngredientRef[] | null;
  aiBusy: boolean;
  onChange: (changes: Partial<InvoiceReviewLine>) => void;
  /** Restaura un insumo archivado; true si quedó activo. */
  onRestore: (candidate: IngredientCandidate) => Promise<boolean>;
};

/** ¿La línea debe mostrar el panel? */
export function showsDecision(line: InvoiceReviewLine, catalog: PreparedCatalog | null): boolean {
  if (line.pendingDecision) return true;
  // El bloque «insumos nuevos por crear» se ocupa de esas líneas.
  if (line.ingredientId || inNewBlock(line)) return false;
  const realCandidates = (line.candidates ?? []).some((c) => !c.reasons.includes("same_kind"));
  return (line.confirmedNew === true && realCandidates) || newNameWarnings(line, catalog).length > 0;
}

/** Buscar un insumo existente: el buscador tolerante y, de respaldo, «contiene». */
export function searchIngredients(query: string, ingredients: IngredientRef[] | null, catalog: PreparedCatalog | null): IngredientRef[] {
  const needle = query.trim();
  if (!needle || !ingredients) return [];
  const found = new Set([
    ...(catalog ? searchCatalog(needle, catalog) : []),
    ...ingredients.filter((i) => fold(i.name).includes(fold(needle))).map((i) => i.id),
  ]);
  return ingredients.filter((i) => found.has(i.id)).slice(0, 8);
}

export function InvoiceLineDecision({ line: l, catalog, ingredients, aiBusy, onChange, onRestore }: Props) {
  const t = useTranslations("opErp");
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [restoring, setRestoring] = useState<string | null>(null);
  const [restoreFailed, setRestoreFailed] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const warnings = useMemo(() => newNameWarnings(l, catalog), [l, catalog]);
  const candidates = l.candidates ?? [];
  const suggestion = l.aiSuggestion;
  // La IA solo marca el candidato que cree que es el mismo (no elige).
  const aiBacks = (id: string) => suggestion?.ingredientId === id
    && (suggestion.verdict === "same" || suggestion.verdict === "same_other_presentation");
  const results = useMemo(() => searchIngredients(query, ingredients, catalog), [query, ingredients, catalog]);

  async function pick(candidate: IngredientCandidate) {
    if (!candidate.active) {
      if (!window.confirm(t("simRestoreConfirm", { name: candidate.name }))) return;
      setRestoring(candidate.id);
      setRestoreFailed(false);
      const ok = await onRestore(candidate);
      setRestoring(null);
      if (!ok) {
        setRestoreFailed(true);
        return;
      }
    }
    onChange(chooseCandidate(l, candidate));
  }

  // Los que evaluó la IA son los mismos que se ven: los primeros
  // VISIBLE_CANDIDATES y el resto tras «Ver N más» (el sugerido, siempre).
  const visible = candidates.filter((c, i) => showAll || i < VISIBLE_CANDIDATES || aiBacks(c.id));
  const hidden = candidates.length - visible.length;
  // scroll-mt: al llevar el foco aquí, la cabecera fija de la tabla no lo tapa.
  const panel = "scroll-mt-12 rounded-xl border border-terracotta/40 bg-terracotta/[0.06] p-2.5 space-y-2";

  // «Es un insumo nuevo» (o un nombre nuevo que se parece a otro): nombre y avisos.
  if (!l.pendingDecision) {
    return (
      <div data-testid="invoice-line-decision" data-decision-key={l.key} className={panel}
        data-review-pending={warnings.length > 0 ? `l:${l.key}` : undefined}>
        <label className="block text-xs font-medium" htmlFor={`new-name-${l.key}`}>{t("invDecideNewName")}</label>
        <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto] gap-2">
          <NameField id={`new-name-${l.key}`} value={l.ingredientName} maxLength={120} className={inputCls}
            data-review-pending={l.ingredientName.trim() ? undefined : `n:${l.key}`}
            onChange={(ingredientName) => onChange({ ingredientName, manuallySelected: true, aliasUnavailable: false })} />
          <select value={l.measureKind} aria-label={t("invReviewMeasureKind")} className={inputCls + " sm:w-40"}
            onChange={(e) => onChange(chooseInvoiceIngredient(l, { id: null, name: l.ingredientName, measureKind: e.target.value as MeasureKind }))}>
            <option value="mass">{t("invReviewMeasureMass")}</option>
            <option value="volume">{t("invReviewMeasureVolume")}</option>
            <option value="count">{t("invReviewMeasureCount")}</option>
          </select>
        </div>
        <p className="text-[11px] text-op-muted">{t("invDecideNewHint")}</p>
        {warnings.length > 0 && (
          <div role="alert" className="space-y-1.5">
            <p className="text-xs font-medium text-terracotta">{t("invDecideNameWarning")}</p>
            {warnings.map((c) => (
              <div key={c.id} className="flex flex-col sm:flex-row sm:items-center gap-2 rounded-lg border border-op-border bg-op-surface p-2">
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-1.5 text-sm font-medium break-words">{c.name}{!c.active && <ArchivedBadge />}</span>
                  <CandidateFacts candidate={c} context="name" />
                </span>
                <span className="flex flex-wrap gap-1.5">
                  <button type="button" className="mp-btn mp-btn--secondary mp-btn--sm" disabled={restoring != null} onClick={() => void pick(c)}>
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
        {restoreFailed && <p role="alert" className="text-xs text-danger">{t("simRestoreFailed")}</p>}
        {candidates.length > 0 && (
          <button type="button" className="text-[11px] font-medium text-op-muted hover:text-ink min-h-[32px]" onClick={() => onChange(reopenDecision(l))}>
            {t("invDecideBack")}
          </button>
        )}
      </div>
    );
  }

  return (
    <div data-testid="invoice-line-decision" data-decision-key={l.key} className={panel} data-review-pending={`l:${l.key}`}>
      <div className="flex flex-wrap items-baseline gap-x-2">
        <p className="text-sm font-medium">{t("invDecideTitle")}</p>
        {l.sourceDescription && <p className="text-[11px] text-op-muted break-words">{t("invDecideSource", { text: l.sourceDescription })}</p>}
      </div>
      {aiBusy && !suggestion && <p role="status" className="text-[11px] text-op-muted">{t("invDecideAiThinking")}</p>}
      <ul className="space-y-1.5">
        {visible.map((c) => (
          <li key={c.id}>
            <button type="button" onClick={() => void pick(c)} disabled={restoring != null}
              data-testid="invoice-candidate"
              className="w-full min-h-[44px] rounded-lg border border-op-border bg-op-surface px-3 py-1.5 text-left hover:border-op-text/40 focus-visible:border-op-text/60 disabled:opacity-60">
              <span className="flex flex-wrap items-center gap-1.5">
                <span className="text-sm font-medium break-words">{c.name}</span>
                {!c.active && <ArchivedBadge />}
                {aiBacks(c.id) && (
                  <span className="px-1.5 h-5 inline-flex items-center rounded-full text-[10px] font-medium bg-op-info/12 text-op-info whitespace-nowrap">
                    {t("invDecideAiChip")}
                  </span>
                )}
                <span className="ml-auto text-[11px] font-medium text-op-muted whitespace-nowrap">
                  {restoring === c.id ? t("loading") : c.active ? t("simUseThis") : t("simRestoreUse")}
                </span>
              </span>
              <CandidateFacts candidate={c} />
              {aiBacks(c.id) && suggestion?.reason && (
                <span className="block mt-0.5 text-[11px] leading-snug text-op-info">{suggestion.reason}</span>
              )}
            </button>
          </li>
        ))}
      </ul>
      {hidden > 0 && (
        <button type="button" data-testid="invoice-candidates-more" onClick={() => setShowAll(true)}
          className="text-[11px] font-medium text-op-muted hover:text-ink min-h-[32px]">
          {t("invDecideShowMore", { count: hidden })}
        </button>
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
      <div className="flex flex-wrap gap-2">
        <button type="button" className="mp-btn mp-btn--secondary mp-btn--sm" onClick={() => { setSearching((s) => !s); setQuery(""); }}>
          {searching ? t("cancel") : t("invDecideSearch")}
        </button>
        <button type="button" className="mp-btn mp-btn--secondary mp-btn--sm" data-testid="invoice-decide-new"
          onClick={() => onChange(confirmNewIngredient(l, cleanIngredientName(l.sourceDescription || l.ingredientName) || l.ingredientName))}>
          {t("invDecideNew")}
        </button>
      </div>
    </div>
  );
}

function fold(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
}

/** El mismo buscador tolerante (erratas, abreviaturas), solo activos. */
function searchCatalog(needle: string, catalog: PreparedCatalog): string[] {
  return findIngredientCandidates(needle, catalog, { limit: 8 }).candidates.filter((c) => c.active).map((c) => c.id);
}
