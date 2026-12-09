"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { canTogglePos, posSettingsPayload } from "@/lib/pos/posSwitch";

/**
 * Configuración → Caja: los interruptores del POS de mostrador.
 *
 * El dueño enciende acá la pantalla de caja para su comercio. Es un módulo
 * independiente del modo de servicio: un mostrador la usa como su pantalla
 * principal de venta y un restaurante de mesas puede encenderla para vender
 * en barra o para llevar.
 *
 * Mientras `enabled` está apagado no hay nada más que decidir, así que los
 * sub-interruptores quedan ocultos (no deshabilitados): menos ruido.
 */
export function CajaConfigClient({
  canEnable,
  pilot,
  initialEnabled,
  initialTipSuggested,
  initialPrintTicket,
  /** Default de impresión del modo de servicio, para rotular «Automático». */
  printTicketDefault,
  counterMode,
}: {
  /**
   * ¿Puede ESTE usuario encender la caja? Lo decide el SERVIDOR con la
   * sesión real; el cliente sólo lo pinta.
   */
  canEnable: boolean;
  /** Puede encenderla, pero la pantalla todavía no se publicó. */
  pilot: boolean;
  initialEnabled: boolean;
  initialTipSuggested: boolean;
  initialPrintTicket: boolean | null;
  printTicketDefault: boolean;
  counterMode: boolean;
}) {
  const t = useTranslations("opPosCfg");
  const router = useRouter();
  const [enabled, setEnabled] = useState(initialEnabled);
  const [tipSuggested, setTipSuggested] = useState(initialTipSuggested);
  const [printTicket, setPrintTicket] = useState<boolean | null>(initialPrintTicket);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  async function save() {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch("/api/operator/settings/pos", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          posSettingsPayload({ enabled, initialEnabled, tipSuggested, printTicket }),
        ),
      });
      if (!res.ok) {
        const code = await res
          .json()
          .then((j: { error?: unknown }) => (typeof j.error === "string" ? j.error : null))
          .catch(() => null);
        setMsg({
          kind: "error",
          text: code === "pos_screen_not_shipped" ? t("soonNotice") : t("saveError"),
        });
        return;
      }
      setMsg({ kind: "ok", text: t("savedOk") });
      router.refresh();
    } catch {
      // Sin red el `fetch` RECHAZA: sin este catch el botón se quedaba
      // deshabilitado para siempre y había que recargar la página.
      setMsg({ kind: "error", text: t("saveError") });
    } finally {
      setBusy(false);
    }
  }

  const printOptions: { value: "auto" | "on" | "off"; label: string }[] = [
    {
      value: "auto",
      label: t(printTicketDefault ? "printAutoOn" : "printAutoOff"),
    },
    { value: "on", label: t("printAlways") },
    { value: "off", label: t("printNever") },
  ];
  const printValue: "auto" | "on" | "off" =
    printTicket === null ? "auto" : printTicket ? "on" : "off";

  function choosePrint(value: "auto" | "on" | "off") {
    setPrintTicket(value === "auto" ? null : value === "on");
  }

  /** Flechas dentro del grupo: elige el vecino y le pasa el foco. */
  function movePrintFocus(e: React.KeyboardEvent<HTMLButtonElement>, index: number) {
    const step = e.key === "ArrowRight" || e.key === "ArrowDown"
      ? 1
      : e.key === "ArrowLeft" || e.key === "ArrowUp"
        ? -1
        : 0;
    if (step === 0) return;
    e.preventDefault();
    const next = (index + step + printOptions.length) % printOptions.length;
    choosePrint(printOptions[next].value);
    const group = e.currentTarget.parentElement;
    const target = group?.children[next];
    if (target instanceof HTMLElement) target.focus();
  }

  return (
    <div className="space-y-4">
      {(!canEnable || pilot) && (
        <div
          role="note"
          className="rounded-xl border border-[#C98A2E]/40 bg-[#C98A2E]/10 px-5 py-4 text-[13px] text-[#7F5A1F] leading-relaxed"
        >
          {pilot ? t("pilotNotice") : t("soonNotice")}
        </div>
      )}
      <div className="mp-panel">
        <SettingRow
          title={t("enableTitle")}
          description={t("enableDesc")}
          control={
            <Toggle
              on={enabled}
              onChange={setEnabled}
              label={t("enableTitle")}
              // Quien no puede encenderla —el servidor lo rechaza igual
              // con 409— sí puede apagar una que ya lo esté: es la
              // vuelta atrás del dueño.
              disabled={!canTogglePos({ canEnable, enabled })}
            />
          }
        />

        {enabled && (
          <>
            <SettingRow
              title={t("tipTitle")}
              description={t("tipDesc")}
              control={
                <Toggle
                  on={tipSuggested}
                  onChange={setTipSuggested}
                  label={t("tipTitle")}
                />
              }
            />
            <div className="px-5 py-4 border-t border-op-border">
              <h3 className="text-[15px] font-semibold">{t("printTitle")}</h3>
              <p className="text-[13px] text-op-muted mt-1 leading-relaxed">
                {t("printDesc")}
              </p>
              <div className="mp-seg mt-3" role="radiogroup" aria-label={t("printTitle")}>
                {printOptions.map((o, i) => (
                  <button
                    key={o.value}
                    type="button"
                    role="radio"
                    aria-checked={printValue === o.value}
                    // `data-active` es lo que pinta el resalte del grupo
                    // segmentado (workspace: `.mp-seg__i[data-active="true"]`).
                    data-active={printValue === o.value}
                    // Un radiogroup se recorre con flechas y es UN solo parada
                    // de tabulación: sólo el elegido entra en el orden de tabs.
                    tabIndex={printValue === o.value ? 0 : -1}
                    onKeyDown={(e) => movePrintFocus(e, i)}
                    onClick={() => choosePrint(o.value)}
                    className="mp-seg__i"
                  >
                    {o.label}
                  </button>
                ))}
              </div>
            </div>
          </>
        )}
      </div>

      <div className="rounded-xl border border-op-border bg-op-surface px-5 py-4 text-[13px] text-op-muted leading-relaxed">
        {counterMode ? t("serviceModeCounterNote") : t("serviceModeTableNote")}
      </div>

      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={save}
          disabled={busy}
          className="mp-btn mp-btn--primary"
        >
          {busy ? t("saving") : t("save")}
        </button>
        {msg && (
          <span
            role="status"
            className={
              "text-sm " + (msg.kind === "ok" ? "text-ok" : "text-danger")
            }
          >
            {msg.text}
          </span>
        )}
      </div>
    </div>
  );
}

function SettingRow({
  title,
  description,
  control,
}: {
  title: string;
  description: string;
  control: React.ReactNode;
}) {
  return (
    <div className="px-5 py-4 flex items-start gap-4 border-t border-op-border first:border-t-0">
      <div className="min-w-0 flex-1">
        <h3 className="text-[15px] font-semibold">{title}</h3>
        <p className="text-[13px] text-op-muted mt-1 leading-relaxed">{description}</p>
      </div>
      {control}
    </div>
  );
}

function Toggle({
  on,
  onChange,
  label,
  disabled = false,
}: {
  on: boolean;
  onChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className={
        "shrink-0 w-12 h-7 rounded-full transition-colors relative mt-0.5 " +
        (disabled ? "opacity-40 cursor-not-allowed " : "") +
        (on ? "bg-ok" : "bg-op-border")
      }
    >
      <span
        className={
          "absolute top-0.5 w-6 h-6 rounded-full bg-white shadow transition-all " +
          (on ? "left-[1.375rem]" : "left-0.5")
        }
      />
    </button>
  );
}
