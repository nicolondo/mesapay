"use client";

import { useId, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import type { BusinessCodeProblem } from "@/lib/payments/businessCode";

type TerminalRow = {
  id: string;
  label: string;
  serialNumber: string | null;
  active: boolean;
};

export type TerminalKeyView =
  | { kind: "own"; masked: string; problem: BusinessCodeProblem | null }
  | { kind: "platform" }
  | { kind: "none" };

const CODE_ERROR_KEY: Record<string, string> = {
  business_code_is_merchant_id: "kushkiTerminalIsMerchantId",
  business_code_is_public_key: "kushkiTerminalIsPublicKey",
};

export function AdminDatafonoKushki({
  restaurantId,
  keyView: initialKeyView,
  hasPlatformFallback,
  devices,
}: {
  restaurantId: string;
  keyView: TerminalKeyView;
  hasPlatformFallback: boolean;
  devices: TerminalRow[];
}) {
  const t = useTranslations("opAdminBilling");
  const router = useRouter();
  const inputId = useId();
  const [keyView, setKeyView] = useState(initialKeyView);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(
    null,
  );

  async function save(value: string, isClear = false) {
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
        const errKey =
          typeof j.error === "string" ? CODE_ERROR_KEY[j.error] : undefined;
        setMsg({
          kind: "error",
          text: t(
            errKey ??
              (isClear ? "kushkiTerminalClearFailed" : "kushkiTerminalSaveFailed"),
          ),
        });
        return;
      }
      const masked = typeof j.masked === "string" ? j.masked : null;
      setKeyView(
        masked
          ? { kind: "own", masked, problem: null }
          : hasPlatformFallback && !value.trim()
            ? { kind: "platform" }
            : { kind: "none" },
      );
      setCode("");
      setMsg({
        kind: "ok",
        text: value.trim()
          ? t("kushkiTerminalSaved")
          : t("kushkiTerminalCleared"),
      });
      router.refresh();
    } catch {
      setMsg({
        kind: "error",
        text: t(
          isClear ? "kushkiTerminalClearFailed" : "kushkiTerminalSaveFailed",
        ),
      });
    } finally {
      setBusy(false);
    }
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = code.trim();
    if (trimmed) void save(trimmed);
  }

  const placeholder =
    keyView.kind === "own"
      ? t("kushkiTerminalBusinessCodeReplacePlaceholder")
      : t("kushkiTerminalBusinessCodePlaceholder");

  return (
    <div className="rounded-2xl border border-op-border bg-op-surface p-5">
      <div className="font-display text-lg mb-1">{t("kushkiTerminalTitle")}</div>
      <p className="text-xs text-op-muted mb-4">{t("kushkiTerminalIntro")}</p>

      <p className="text-sm mb-3" role="status">
        {keyView.kind === "own" ? (
          <>
            {t("kushkiTerminalBusinessCodeSaved")}{" "}
            <span className="font-mono tabular">{keyView.masked}</span>
          </>
        ) : keyView.kind === "platform" ? (
          t("kushkiTerminalBusinessCodePlatform")
        ) : (
          t("kushkiTerminalBusinessCodeNone")
        )}
      </p>
      {keyView.kind === "own" && keyView.problem && (
        <p className="text-xs text-danger mb-3" role="alert">
          {t(CODE_ERROR_KEY[keyView.problem])}
        </p>
      )}

      <form onSubmit={onSubmit} className="space-y-2">
        <label
          htmlFor={inputId}
          className="block font-mono text-[10px] tracking-wider uppercase text-op-muted"
        >
          {t("kushkiTerminalBusinessCodeLabel")}
        </label>
        <input
          id={inputId}
          type="password"
          value={code}
          onChange={(e) => {
            setCode(e.target.value);
            setMsg(null);
          }}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          className="w-full h-10 px-3 rounded-lg border border-op-border bg-op-bg text-sm font-mono focus:outline-none focus:border-terracotta"
        />
        <div className="flex flex-wrap gap-2 pt-1">
          <button
            type="submit"
            disabled={busy || !code.trim()}
            className="mp-btn mp-btn--primary mp-btn--sm"
          >
            {busy ? t("saving") : t("save")}
          </button>
          {keyView.kind === "own" && (
            <button
              type="button"
              onClick={() => {
                if (
                  window.confirm(
                    t(
                      hasPlatformFallback
                        ? "kushkiTerminalClearConfirmPlatform"
                        : "kushkiTerminalClearConfirm",
                    ),
                  )
                ) {
                  void save("", true);
                }
              }}
              disabled={busy}
              className="mp-btn mp-btn--ghost mp-btn--sm"
            >
              {t("kushkiTerminalClear")}
            </button>
          )}
        </div>
      </form>

      {msg && (
        <p
          role={msg.kind === "error" ? "alert" : "status"}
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