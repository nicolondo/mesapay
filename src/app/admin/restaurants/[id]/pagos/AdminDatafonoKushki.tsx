"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

type TerminalRow = {
  id: string;
  label: string;
  serialNumber: string | null;
  active: boolean;
};

const CODE_ERROR_KEY: Record<string, string> = {
  business_code_is_merchant_id: "kushkiTerminalIsMerchantId",
  business_code_is_public_key: "kushkiTerminalIsPublicKey",
};

export function AdminDatafonoKushki({
  restaurantId,
  initialMasked,
  devices,
}: {
  restaurantId: string;
  initialMasked: string | null;
  devices: TerminalRow[];
}) {
  const t = useTranslations("opAdminBilling");
  const router = useRouter();
  const [masked, setMasked] = useState(initialMasked);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(
    null,
  );

  async function save(value: string) {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch(
        `/api/admin/restaurants/${restaurantId}/terminal-business-code`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ businessCode: value }),
        },
      );
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        const key =
          typeof j.error === "string" ? CODE_ERROR_KEY[j.error] : undefined;
        setMsg({ kind: "error", text: t(key ?? "kushkiTerminalSaveFailed") });
        return;
      }
      setMasked(typeof j.masked === "string" ? j.masked : null);
      setCode("");
      setMsg({
        kind: "ok",
        text: value.trim()
          ? t("kushkiTerminalSaved")
          : t("kushkiTerminalCleared"),
      });
      router.refresh();
    } catch {
      setMsg({ kind: "error", text: t("kushkiTerminalSaveFailed") });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-2xl border border-op-border bg-op-surface p-5">
      <div className="font-display text-lg mb-1">{t("kushkiTerminalTitle")}</div>
      <p className="text-xs text-op-muted mb-4">{t("kushkiTerminalIntro")}</p>

      <div className="font-mono text-[10px] tracking-wider uppercase text-op-muted mb-2">
        {t("kushkiTerminalBusinessCodeLabel")}
      </div>
      <p className="text-sm mb-3" role="status">
        {masked ? (
          <>
            {t("kushkiTerminalBusinessCodeSaved")}{" "}
            <span className="font-mono tabular">{masked}</span>
          </>
        ) : (
          t("kushkiTerminalBusinessCodeNone")
        )}
      </p>

      <div className="flex flex-col sm:flex-row gap-2">
        <input
          type="text"
          value={code}
          onChange={(e) => {
            setCode(e.target.value);
            setMsg(null);
          }}
          placeholder={
            masked
              ? t("kushkiTerminalBusinessCodeReplacePlaceholder")
              : t("kushkiTerminalBusinessCodePlaceholder")
          }
          autoComplete="off"
          spellCheck={false}
          className="flex-1 h-10 px-3 rounded-lg border border-op-border bg-op-bg text-sm font-mono focus:outline-none focus:border-terracotta"
        />
        <button
          type="button"
          onClick={() => void save(code.trim())}
          disabled={busy || !code.trim()}
          className="mp-btn mp-btn--primary mp-btn--sm"
        >
          {busy ? t("saving") : t("save")}
        </button>
        {masked && (
          <button
            type="button"
            onClick={() => {
              if (window.confirm(t("kushkiTerminalClearConfirm"))) void save("");
            }}
            disabled={busy}
            className="mp-btn mp-btn--ghost mp-btn--sm"
          >
            {t("kushkiTerminalClear")}
          </button>
        )}
      </div>

      {msg && (
        <p
          className={
            "mt-2 text-xs " + (msg.kind === "ok" ? "text-ok" : "text-danger")
          }
        >
          {msg.text}
        </p>
      )}

      <div className="mt-6">
        <div className="font-mono text-[10px] tracking-wider uppercase text-op-muted mb-2">
          {t("kushkiTerminalDevicesTitle")}
        </div>
        {devices.length === 0 ? (
          <p className="text-sm text-op-muted">{t("kushkiTerminalDevicesEmpty")}</p>
        ) : (
          <ul className="divide-y divide-op-border border-y border-op-border text-sm">
            {devices.map((d) => (
              <li
                key={d.id}
                className="py-2 grid grid-cols-1 sm:grid-cols-3 gap-1 sm:gap-3"
              >
                <span className="font-medium">{d.label}</span>
                <span className="font-mono text-op-muted tabular text-xs sm:text-sm">
                  {d.serialNumber?.trim()
                    ? d.serialNumber
                    : t("kushkiTerminalDeviceNoSerial")}
                </span>
                <span
                  className={
                    d.active ? "text-ok text-xs sm:text-sm" : "text-op-muted text-xs sm:text-sm"
                  }
                >
                  {d.active
                    ? t("kushkiTerminalDeviceActive")
                    : t("kushkiTerminalDeviceInactive")}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}