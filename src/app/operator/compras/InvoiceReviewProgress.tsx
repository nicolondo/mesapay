"use client";

// Progreso de la revisión de una factura: cuántas decisiones quedan («3 de 7
// decisiones pendientes»: pares que parecen el mismo insumo, líneas que se
// parecen a uno del catálogo, nombres nuevos con un parecido), luego confirmar
// los insumos nuevos, y «Siguiente pendiente» lleva la vista y el foco a la
// próxima. Va en la cabecera fija: se ve siempre mientras se recorren líneas.
import { useTranslations } from "next-intl";

export function InvoiceReviewProgress({ pending, total, newToConfirm, done, onNext }: {
  /** Decisiones que faltan. */
  pending: number;
  /** Decisiones que ha tenido esta factura (las tomadas y las que faltan). */
  total: number;
  /** Insumos nuevos por confirmar en su bloque. */
  newToConfirm: number;
  /** Hubo algo que decidir o confirmar y ya está todo. */
  done: boolean;
  onNext: () => void;
}) {
  const t = useTranslations("opErp");
  const chip = "px-2.5 h-7 inline-flex items-center rounded-full text-xs font-medium whitespace-nowrap tabular-nums";
  if (pending === 0 && newToConfirm === 0 && !done) return null;
  return (
    // «Todo decidido» no gasta una fila de la cabecera en el celular.
    <div data-testid="invoice-review-progress"
      className={(pending === 0 && newToConfirm === 0 ? "hidden md:flex" : "flex") + " items-center gap-1.5 min-w-0"}>
      <span role="status" aria-live="polite"
        className={chip + (pending > 0 ? " bg-terracotta text-bone"
          : newToConfirm > 0 ? " bg-op-info/12 text-op-info" : " bg-[#2E7D32]/15 text-[#2E7D32]")}>
        {pending > 0
          ? t("invProgressPending", { pending, total: Math.max(total, pending) })
          : newToConfirm > 0 ? t("invProgressNewStep", { count: newToConfirm }) : t("invProgressDone")}
      </span>
      {(pending > 0 || newToConfirm > 0) && (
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
