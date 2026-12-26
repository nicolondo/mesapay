"use client";

// «N insumos nuevos por crear»: las líneas de la factura que crearían un
// insumo sin parecidos que decidir una a una. Nada se crea en silencio: se
// revisan el nombre limpio y la unidad y se confirman juntas con un solo
// botón; cualquiera se puede corregir («Buscar un insumo existente»). Si una
// línea tiene insumos del «mismo tipo de producto», se ven aquí para elegirlos.
// Dos líneas nuevas que parecen el mismo insumo («Limon tahiti» y «Limon
// taiti») piden decidir «uno solo o dos» antes de crear; una fila con un aviso
// pendiente no sale con el botón.
//
// Denso a propósito (queja: «no deja ver bien la información»): un solo
// recuadro, una fila por insumo con «en la factura / nombre / se mide en» en
// el ancho de escritorio y los pares en una fila con la pregunta y los
// botones. Las decisiones llevan `data-review-pending` para «Siguiente
// pendiente».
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
import { inputCls, NameField, type IngredientRef } from "./shared";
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
  /** No quedan decisiones: crear (y sus avisos) es el siguiente paso pendiente. */
  nextStep?: boolean;
};

/**
 * Columnas de una fila según el ancho del bloque: en el celular, lo que dice
 * la factura, el nombre a todo el ancho y debajo la medida y el buscador;
 * desde 28rem, nombre, medida y buscador en una fila; desde 48rem, todo en
 * una fila con «en la factura» a la izquierda. El nombre completo cabe.
 */
const ROW_GRID = "grid-cols-1 @xs:grid-cols-[minmax(0,1fr)_2.5rem] @md:grid-cols-[minmax(0,1fr)_10.5rem_2.5rem] @md:items-center "
  + "@3xl:grid-cols-[minmax(0,0.7fr)_minmax(0,1.4fr)_10.5rem_2.5rem]";
/** Controles: altos para el dedo en el celular, compactos en escritorio. */
const CONTROL = "w-full min-h-[44px] @md:min-h-9 px-2.5 rounded-lg border border-op-border bg-op-bg text-sm "
  + "focus:outline-none focus:border-op-text/40";

export function NewIngredientsBlock({ lines, catalog, ingredients, onChange, onConfirm, onRestore, nextStep = false }: Props) {
  const t = useTranslations("opErp");
  const rows = lines.filter(inNewBlock);
  const ready = useMemo(() => newBlockReady(lines, catalog), [lines, catalog]);
  const byKey = new Map(lines.map((l) => [l.key, l]));
  // Todos los pares (también entre líneas ya confirmadas, p. ej., tras
  // renombrar una): Confirmar los bloquea, así que se ven aquí.
  const pairs = similarNewLines(lines);
  if (rows.length === 0 && pairs.length === 0) return null;
  const waiting = rows.length - ready.length;
  return (
    <section data-testid="new-ingredients-block" aria-labelledby={rows.length > 0 ? "new-ingredients-title" : undefined}
      className="@container scroll-mt-3 rounded-2xl border border-op-info/30 bg-op-info/[0.04] px-3 py-2.5 space-y-2">
      {rows.length > 0 && (
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
          <h3 id="new-ingredients-title" className="text-sm font-semibold">{t("invNewBlockTitle", { count: rows.length })}</h3>
          <p className="text-[11px] text-op-muted">{t("invNewBlockHint")}</p>
        </div>
      )}
      {pairs.length > 0 && (
        <ul className="space-y-1.5">
          {pairs.map((p) => {
            const a = byKey.get(p.a);
            const b = byKey.get(p.b);
            if (!a || !b) return null;
            return (
              <li key={`${p.a}-${p.b}`} role="alert" data-testid="new-ingredients-pair" data-review-pending={`p:${p.a}-${p.b}`}
                className="scroll-mt-3 grid gap-1.5 @xl:grid-cols-[minmax(0,1fr)_auto] @xl:items-center rounded-r-lg border-l-[3px] border-terracotta bg-terracotta/[0.07] pl-2.5 pr-2 py-1.5">
                <div className="min-w-0">
                  <p className="text-[11px] font-medium text-terracotta">{t(p.exactName ? "invNewPairExactName" : "invNewPairTitle")}</p>
                  <p className="text-sm flex flex-wrap gap-x-3 gap-y-0.5">
                    {[a, b].map((l) => (
                      <span key={l.key} className="break-words">
                        «{l.ingredientName.trim()}»{" "}
                        <span className="font-mono text-[11px] text-op-muted whitespace-nowrap">{unitSymbols(l.measureKind)}</span>
                      </span>
                    ))}
                  </p>
                </div>
                <span className="flex flex-wrap gap-1.5">
                  <button type="button" className="mp-btn mp-btn--secondary mp-btn--sm whitespace-nowrap" onClick={() => onChange(b.key, sameAsLine(b, a))}>
                    {t("invNewPairOne")}
                  </button>
                  {/* Con el mismo nombre exacto no pueden ser dos: se renombra una. */}
                  {!p.exactName && (
                    <button type="button" className="mp-btn mp-btn--secondary mp-btn--sm whitespace-nowrap" onClick={() => onChange(b.key, markDistinctLines(b, a.key))}>
                      {t("invNewPairTwo")}
                    </button>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {rows.length > 0 && (<>
      <div aria-hidden="true"
        className="hidden @3xl:grid @3xl:grid-cols-[minmax(0,0.7fr)_minmax(0,1.4fr)_10.5rem_2.5rem] gap-x-2 px-0.5 font-mono text-[10px] tracking-[0.08em] uppercase text-op-muted">
        <span>{t("invNewColSource")}</span>
        <span>{t("invDecideNewName")}</span>
        <span>{t("invReviewMeasureKind")}</span>
      </div>
      <ul className="divide-y divide-op-border/70 border-y border-op-border/70">
        {rows.map((l) => (
          <NewRow key={l.key} line={l} catalog={catalog} ingredients={ingredients} nextStep={nextStep}
            onChange={(changes) => onChange(l.key, changes)} onRestore={onRestore} />
        ))}
      </ul>
      <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1.5">
        {waiting > 0 && ready.length > 0 && (
          <p className="text-[11px] text-op-muted mr-auto">{t("invNewBlockWaiting", { count: waiting })}</p>
        )}
        <button type="button" data-testid="new-ingredients-create" disabled={ready.length === 0}
          data-review-pending={nextStep && ready.length > 0 ? "create" : undefined}
          onClick={() => onConfirm(ready.map((l) => l.key))}
          className="scroll-mt-3 mp-btn mp-btn--primary w-full @md:w-auto">
          {t("invNewBlockCreate", { count: ready.length })}
        </button>
      </div>
      </>)}
    </section>
  );
}

function NewRow({ line: l, catalog, ingredients, nextStep, onChange, onRestore }: {
  line: InvoiceReviewLine;
  nextStep: boolean;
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
  const searchLabel = searching ? t("cancel") : t("invNewBlockSearch");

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
    <li data-testid="new-ingredient-row" className={"grid gap-x-2 gap-y-1 py-1.5 px-0.5 " + ROW_GRID}>
      <p className="@xs:col-span-2 @md:col-span-3 @3xl:col-span-1 text-xs text-op-muted break-words">
        {l.sourceDescription && (
          <>
            <span className="@3xl:hidden">{t("invDecideSource", { text: l.sourceDescription })}</span>
            <span className="hidden @3xl:inline">{l.sourceDescription}</span>
          </>
        )}
      </p>
      {/* Sin nombre no se puede crear: es un pendiente («Siguiente pendiente» llega aquí). */}
      <NameField value={l.ingredientName} maxLength={120} className={"@xs:col-span-2 @md:col-span-1 " + CONTROL}
        data-review-pending={l.ingredientName.trim() ? undefined : `n:${l.key}`}
        aria-label={t("invDecideNewName")} placeholder={t("invDecideNewName")}
        onChange={(ingredientName) => onChange({ ingredientName, aliasUnavailable: false })} />
      <select value={l.measureKind} aria-label={t("invReviewMeasureKind")} className={CONTROL + " px-2"}
        onChange={(e) => onChange(chooseInvoiceIngredient(l, { id: null, name: l.ingredientName, measureKind: e.target.value as MeasureKind }))}>
        <option value="mass">{t("invReviewMeasureMass")}</option>
        <option value="volume">{t("invReviewMeasureVolume")}</option>
        <option value="count">{t("invReviewMeasureCount")}</option>
      </select>
      {/* Buscar un insumo existente: un icono junto a la medida; con el texto
          solo en un bloque muy estrecho, en su propia fila. */}
      <button type="button" title={searchLabel} aria-expanded={searching}
        className="justify-self-start @xs:justify-self-center inline-flex items-center gap-1.5 min-h-[32px] @xs:w-9 @xs:h-9 @xs:justify-center rounded-lg text-[11px] font-medium text-op-muted hover:text-op-text @xs:hover:bg-op-bg"
        onClick={() => { setSearching((value) => !value); setQuery(""); }}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          {searching ? <path d="M6 6l12 12M18 6L6 18" /> : <><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></>}
        </svg>
        <span className="@xs:sr-only">{searchLabel}</span>
      </button>
      {warnings.length > 0 && (
        <div role="alert" data-review-pending={nextStep ? `w:${l.key}` : undefined} className="scroll-mt-3 col-span-full space-y-1 pb-0.5">
          <p className="text-xs font-medium text-terracotta">{t("invDecideNameWarning")}</p>
          {warnings.map((c) => (
            <div key={c.id} className="flex flex-col @xl:flex-row @xl:items-center gap-1.5 border-l-[3px] border-terracotta/60 pl-2.5">
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-1.5 text-sm font-medium break-words">{c.name}{!c.active && <ArchivedBadge />}</span>
                <CandidateFacts candidate={c} context="name" />
              </span>
              <span className="flex flex-wrap gap-1.5">
                <button type="button" className="mp-btn mp-btn--secondary mp-btn--sm whitespace-nowrap" onClick={() => void use(c)}>
                  {c.active ? t("simUseThis") : t("simRestoreUse")}
                </button>
                <button type="button" className="mp-btn mp-btn--secondary mp-btn--sm whitespace-nowrap" onClick={() => onChange(acknowledgeDistinct(l, [c.id]))}>
                  {t("invDecideDistinct")}
                </button>
              </span>
            </div>
          ))}
        </div>
      )}
      {sameKind.length > 0 && (
        <div className="col-span-full flex flex-wrap items-center gap-1.5">
          <p className="text-[11px] text-op-muted">{t("invNewBlockSameKind")}</p>
          <ul className="contents">
            {sameKind.map((c) => (
              <li key={c.id}>
                <button type="button" onClick={() => void use(c)} title={t("simUseThis")}
                  className="min-h-[32px] px-2.5 rounded-full border border-op-border bg-op-bg text-xs text-left hover:border-op-text/40 inline-flex items-center gap-1.5">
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
            <p className="basis-full text-[11px] leading-snug text-op-info">{l.aiSuggestion.reason}</p>
          )}
        </div>
      )}
      {restoreFailed && <p role="alert" className="col-span-full text-xs text-danger">{t("simRestoreFailed")}</p>}
      {searching && (
        <div className="col-span-full">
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
    </li>
  );
}
