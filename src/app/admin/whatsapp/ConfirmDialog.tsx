"use client";

import { useTranslations } from "next-intl";
import { AppDialog } from "@/components/ui/AppDialog";

/** Confirmación explícita para acciones que borran o cambian algo serio. */
export function ConfirmDialog({ title, body, confirmLabel, danger = false, busy = false, error, onConfirm, onClose }: {
  title: string;
  body: string;
  confirmLabel: string;
  danger?: boolean;
  busy?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const t = useTranslations("adminWhatsapp");
  return (
    <AppDialog label={title} onClose={busy ? () => {} : onClose} placement="center" className="rounded-2xl">
      <div className="space-y-3 p-5">
        <h2 className="font-display text-lg">{title}</h2>
        <p className="text-sm leading-relaxed text-op-muted">{body}</p>
        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2 pt-1">
          <button type="button" autoFocus className="mp-btn mp-btn--ghost" onClick={onClose} disabled={busy}>{t("cancel")}</button>
          <button type="button" className={`mp-btn ${danger ? "mp-btn--danger-solid" : "mp-btn--primary"}`} onClick={onConfirm} disabled={busy} aria-busy={busy}>
            {busy ? t("working") : confirmLabel}
          </button>
        </div>
      </div>
    </AppDialog>
  );
}
