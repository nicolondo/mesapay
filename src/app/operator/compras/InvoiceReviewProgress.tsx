"use client";

// Progreso de la revisión de una factura, por etapas y con la MISMA
// validación que bloquea Confirmar:
// 1) decisiones — «3 de 7 decisiones pendientes»: pares que parecen el mismo
//    insumo, nombres nuevos vacíos o parecidos a uno del catálogo y líneas
//    que se parecen a uno existente;
// 2) «Confirma los N insumos nuevos» (el botón de su bloque);
// 3) completar datos que falten (proveedor, cantidades, importes…);
// 4) «Marca que revisaste las diferencias» (la casilla del pie).
// «Siguiente pendiente» recorre en orden lo que cuenta la etapa actual y
// termina en la casilla. «Todo decidido» solo cuando la validación de Confirmar
// pasa. Va en la cabecera fija: se ve siempre mientras se recorren líneas.
import { useTranslations } from "next-intl";

export type ReviewStage = "decide" | "create" | "fix" | "ack" | "done";

export function InvoiceReviewProgress({ stage, pending, total, newToConfirm, hadSteps, onNext }: {
  stage: ReviewStage;
  /** Decisiones que faltan. */
  pending: number;
  /** Decisiones que ha tenido esta factura (las tomadas y las que faltan). */
  total: number;
  /** Líneas nuevas por confirmar en su bloque. */
  newToConfirm: number;
  /** Hubo alguna etapa por cumplir (si no, no se muestra «Todo decidido»). */
  hadSteps: boolean;
  onNext: () => void;
}) {
  const t = useTranslations("opErp");
  const chip = "px-2.5 min-h-7 py-0.5 inline-flex items-center rounded-full text-xs font-medium tabular-nums";
  if (stage === "done" && !hadSteps) return null;
  const text = stage === "decide" ? t("invProgressPending", { pending, total: Math.max(total, pending) })
    : stage === "create" ? t("invProgressNewStep", { count: newToConfirm })
      : stage === "fix" ? t("invProgressFixStep")
        : stage === "ack" ? t("invProgressAckStep") : t("invProgressDone");
  const tone = stage === "decide" ? " bg-terracotta text-bone"
    : stage === "done" ? " bg-[#2E7D32]/15 text-[#2E7D32]" : " bg-op-info/12 text-op-info";
  return (
    // «Todo decidido» no gasta una fila de la cabecera en el celular.
    <div data-testid="invoice-review-progress" data-stage={stage}
      className={(stage === "done" ? "hidden md:flex" : "flex") + " flex-wrap items-center gap-1.5 min-w-0"}>
      <span role="status" aria-live="polite" className={chip + tone}>{text}</span>
      {stage !== "done" && (
        <button type="button" onClick={onNext}
          className="inline-flex items-center gap-1 min-h-[32px] md:min-h-[36px] px-2.5 rounded-full border border-op-border text-xs font-medium hover:bg-op-bg whitespace-nowrap">
          {t("invProgressNext")}
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"
            strokeLinejoin="round" aria-hidden="true">
            <path d="M6 9l6 6 6-6" />
          </svg>
        </button>
      )}
    </div>
  );
}
