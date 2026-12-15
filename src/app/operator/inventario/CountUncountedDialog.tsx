"use client";

import { useEffect, useRef } from "react";
import { useTranslations } from "next-intl";

/** Aviso antes de avanzar si quedan insumos sin contar en el primer conteo. */
export function CountUncountedDialog({
  context,
  uncounted,
  total,
  busy,
  onPrimary,
  onProceed,
  onDismiss,
}: {
  context: "initial" | "preliminary";
  uncounted: number;
  total: number;
  busy: boolean;
  onPrimary: () => void;
  onProceed: () => void;
  onDismiss: () => void;
}) {
  const t = useTranslations("opErp");
  const primaryRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    primaryRef.current?.focus();
  }, [context, uncounted]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        onDismiss();
        return;
      }
      if (event.key !== "Tab") return;
      const panel = panelRef.current;
      if (!panel) return;
      const focusable = [...panel.querySelectorAll<HTMLElement>("button:not([disabled])")];
      if (focusable.length < 2) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onDismiss]);

  const title = context === "initial" ? t("countUncountedWarnTitleInitial") : t("countUncountedWarnTitleRecount");
  const body =
    context === "initial"
      ? t("countUncountedWarnBodyInitial", { uncounted, total })
      : t("countUncountedWarnBodyRecount", { uncounted, total });
  const primaryLabel =
    context === "initial" ? t("countUncountedKeepCounting") : t("countUncountedReviewPending");
  const proceedLabel =
    context === "initial" ? t("countUncountedProceedPreliminary") : t("countUncountedStartRecountAnyway");

  return (
    <div
      className="fixed inset-0 z-[60] flex items-end justify-center bg-ink/45 p-3 sm:items-center sm:p-4"
      onClick={onDismiss}
    >
      <div
        ref={panelRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="count-uncounted-title"
        aria-describedby="count-uncounted-body"
        className="box-border w-full max-w-md overflow-hidden rounded-2xl border border-op-border bg-op-surface p-4 shadow-xl"
        onClick={(event) => event.stopPropagation()}
      >
        <h3 id="count-uncounted-title" className="font-display text-lg leading-snug">
          {title}
        </h3>
        <p id="count-uncounted-body" className="mt-2 text-sm leading-relaxed text-op-muted">
          {body}
        </p>
        <div className="mt-4 flex min-w-0 flex-col gap-2">
          <button
            ref={primaryRef}
            type="button"
            disabled={busy}
            onClick={onPrimary}
            className="mp-btn mp-btn--primary !h-auto min-h-[44px] w-full max-w-full min-w-0 whitespace-normal px-4 py-3 leading-snug"
          >
            {primaryLabel}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onProceed}
            className="mp-btn mp-btn--ghost !h-auto min-h-[44px] w-full max-w-full min-w-0 whitespace-normal px-4 py-3 leading-snug"
          >
            {proceedLabel}
          </button>
        </div>
      </div>
    </div>
  );
}