"use client";

// «Ya existe un insumo parecido»: lo muestran el alta manual de insumos (la
// ficha y el alta rápida de órdenes y conteo) cuando el servidor responde
// 409 `similar_exists`. «Usar este» lleva al existente; «Es distinto: crear
// de todos modos» repite el alta confirmando esos parecidos como distintos.
import { useTranslations } from "next-intl";
import type { CandidateConflict, CandidateReason, IngredientCandidate } from "@/lib/erp/ingredientCandidates";
import { DISPLAY_UNITS, type MeasureKind } from "@/lib/erp/units";

type T = ReturnType<typeof useTranslations>;

export function unitSymbols(kind: MeasureKind): string {
  return DISPLAY_UNITS[kind].map((u) => u.symbol).join("/");
}

const REASON_KEYS: Record<CandidateReason, string> = {
  same_name: "simReasonSameName",
  plural: "simReasonPlural",
  same_words: "simReasonSameWords",
  same_kind: "simReasonSameKind",
  spelling: "simReasonSpelling",
  abbreviation: "simReasonAbbreviation",
  supplier_history: "simReasonSupplierHistory",
  supplier_alias: "simReasonSupplierAlias",
};

/** De dónde viene el texto comparado: una línea de factura o un nombre escrito. */
export type CandidateContext = "invoice" | "name";

/** Una diferencia, en palabras del usuario. */
export function conflictText(t: T, conflict: CandidateConflict, context: CandidateContext = "invoice"): string {
  switch (conflict.kind) {
    case "extra_text":
      return t(context === "invoice" ? "simConflictExtraInvoice" : "simConflictExtraName", { words: conflict.words.join(", ") });
    case "extra_catalog":
      return t("simConflictExtraCatalog", { words: conflict.words.join(", ") });
    case "subrecipe":
      return t("simConflictSubrecipe");
    default:
      return t("simConflictVersus", { text: conflict.text, catalog: conflict.catalog });
  }
}

/**
 * «Parece el mismo» o «Posible variante distinta», por qué se parece y en
 * qué difiere: bajo el nombre del candidato, a todo el ancho.
 */
export function CandidateFacts({ candidate, context = "invoice" }: { candidate: IngredientCandidate; context?: CandidateContext }) {
  const t = useTranslations("opErp");
  const reasons = candidate.reasons.slice(0, 2).map((r) => t(REASON_KEYS[r]));
  return (
    <span className="block text-[11px] leading-snug text-op-muted">
      {candidate.looksSame && <span className="block font-medium text-ok">{t("simLooksSame")}</span>}
      <span className="font-mono">{unitSymbols(candidate.measureKind)}</span>
      {reasons.length > 0 && <>{" · "}{reasons.join(" · ")}</>}
      {candidate.conflicts.length > 0 && (
        <span className="block text-terracotta">
          <span className="font-medium">{t("simPossibleVariant")}{": "}</span>
          {candidate.conflicts.map((c) => conflictText(t, c, context)).join(" · ")}
        </span>
      )}
    </span>
  );
}

export function ArchivedBadge() {
  const t = useTranslations("opErp");
  return (
    <span className="px-1.5 h-5 inline-flex items-center rounded-full text-[10px] font-medium bg-op-muted/15 text-op-muted shrink-0 whitespace-nowrap">
      {t("simArchived")}
    </span>
  );
}

/** Lee la lista de candidatos de una respuesta 409 (nada si no tiene forma válida). */
export function parseSimilarCandidates(value: unknown): IngredientCandidate[] {
  if (!Array.isArray(value)) return [];
  return value.filter((c): c is IngredientCandidate => !!c && typeof c === "object"
    && typeof (c as IngredientCandidate).id === "string" && typeof (c as IngredientCandidate).name === "string"
    && Array.isArray((c as IngredientCandidate).reasons) && Array.isArray((c as IngredientCandidate).conflicts));
}

export function SimilarIngredientsNotice({
  candidates,
  busy = false,
  onUse,
  onCreateAnyway,
  useLabel,
  context = "name",
}: {
  context?: CandidateContext;
  candidates: IngredientCandidate[];
  busy?: boolean;
  /** Sin esto no se ofrece «Usar este» (p. ej. si la pantalla no puede elegirlo). */
  onUse?: (candidate: IngredientCandidate) => void;
  onCreateAnyway: () => void;
  useLabel?: string;
}) {
  const t = useTranslations("opErp");
  return (
    <div role="alert" data-testid="similar-ingredients" className="rounded-xl border border-terracotta/40 bg-terracotta/[0.06] p-3 space-y-2">
      <div>
        <p className="text-sm font-medium">{t("simTitle")}</p>
        <p className="text-[11px] text-op-muted">{t("simIntro")}</p>
      </div>
      <ul className="space-y-1.5">
        {candidates.map((c) => (
          <li key={c.id} className="flex flex-col sm:flex-row sm:items-center gap-2 rounded-lg border border-op-border bg-op-surface p-2">
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-1.5 text-sm font-medium break-words">{c.name}{!c.active && <ArchivedBadge />}</span>
              <CandidateFacts candidate={c} context={context} />
            </span>
            {onUse && c.active && (
              <button type="button" className="mp-btn mp-btn--secondary mp-btn--sm self-start sm:self-auto" disabled={busy} onClick={() => onUse(c)}>
                {useLabel ?? t("simUseThis")}
              </button>
            )}
          </li>
        ))}
      </ul>
      <button type="button" className="mp-btn mp-btn--secondary mp-btn--sm" disabled={busy} onClick={onCreateAnyway}>
        {t("simCreateAnyway")}
      </button>
    </div>
  );
}
