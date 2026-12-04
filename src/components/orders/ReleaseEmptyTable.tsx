"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";

export function ReleaseEmptyTable({ ids, all = false, onRefresh }: {
  ids: string[];
  all?: boolean;
  onRefresh: () => void | Promise<void>;
}) {
  const t = useTranslations("opTables");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function release() {
    setBusy(true);
    setFailed(false);
    try {
      for (const id of ids) {
        const response = await fetch(`/api/operator/orders/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: "release_empty" }),
        });
        // A table may have received another dish while the list was open.
        if (!response.ok) setFailed(true);
      }
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
      await onRefresh();
    }
  }

  return <div>
    <button type="button" disabled={busy} onClick={release} className="mp-btn mp-btn--secondary">
      {t(all ? "releaseAllEmpty" : "releaseEmpty")}
    </button>
    {failed && <p role="alert" className="text-sm text-danger">{t("releaseEmptyError")}</p>}
  </div>;
}
