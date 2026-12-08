"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";

export function ReleaseEmptyTable({ ids, all = false, block = false, onRefresh, onError }: {
  ids: string[];
  all?: boolean;
  block?: boolean;
  onRefresh: () => void | Promise<void>;
  onError?: (message: string | null) => void;
}) {
  const t = useTranslations("opTables");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reportError = onError ?? setError;

  async function release() {
    setBusy(true);
    reportError(null);
    let released = 0;
    for (const id of ids) {
      try {
        const response = await fetch(`/api/operator/orders/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: "release_empty" }),
        });
        // A table may have received another dish while the list was open.
        if (response.ok) released++;
      } catch {
        // A network error on one request must not skip the remaining tables.
      }
    }
    const failed = ids.length - released;
    if (failed > 0) {
      reportError(all ? t("releaseAllEmptyError", { released, failed }) : t("releaseEmptyError"));
    }
    try {
      await onRefresh();
    } catch {
      if (failed === 0) reportError(t("releaseRefreshError"));
    } finally {
      setBusy(false);
    }
  }

  return <div>
    <button type="button" disabled={busy} onClick={release}
      className={block ? "mp-btn mp-btn--secondary mp-btn--block" : "mp-btn mp-btn--secondary"}>
      {t(all ? "releaseAllEmpty" : "releaseEmpty")}
    </button>
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
  </div>;
}
