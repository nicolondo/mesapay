"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@/i18n/config";
import { formatDate } from "@/lib/format";

type Device = {
  id: string;
  label: string;
  kushkiDeviceId: string;
  serialNumber: string | null;
  active: boolean;
  lastSeenAt: string | null;
};

/**
 * Configuración → Datáfonos. Los datáfonos Kushki son del COMERCIO, no de
 * un mesero: cualquiera del equipo cobra con cualquiera, y al cobrar elige a
 * cuál mandar el cobro (ver lib/payments/terminalChoice.ts). La llave del
 * datáfono la configura MESAPAY; aquí solo se gestionan los equipos.
 */
export function DatafonosClient({
  initial,
  terminalKeyConfigured,
}: {
  initial: Device[];
  /** Si el comercio puede cobrar con datáfono (llave configurada por MESAPAY). */
  terminalKeyConfigured: boolean;
}) {
  const [devices, setDevices] = useState<Device[]>(initial);

  function patch(deviceId: string, next: Partial<Device>) {
    setDevices((prev) =>
      prev.map((d) => (d.id === deviceId ? { ...d, ...next } : d)),
    );
  }

  return (
    <div className="space-y-3">
      <TerminalKeyStatusCard configured={terminalKeyConfigured} />
      <ul className="space-y-3">
        {devices.map((d) => (
          <DeviceCard key={d.id} device={d} onPatch={(next) => patch(d.id, next)} />
        ))}
      </ul>
      <AddDeviceForm onCreated={(d) => setDevices((prev) => [...prev, d])} />
    </div>
  );
}

function TerminalKeyStatusCard({ configured }: { configured: boolean }) {
  const t = useTranslations("opSettings");
  return (
    <div className="rounded-2xl border border-op-border bg-op-surface p-5">
      <p className="text-sm font-medium" role="status">
        {configured
          ? t("datafonosTerminalKeyConfigured")
          : t("datafonosTerminalKeyNotConfigured")}
      </p>
      <p className="text-[11px] text-op-muted mt-2">
        {t("datafonosTerminalKeyManagedByMesapay")}
      </p>
    </div>
  );
}

function AddDeviceForm({ onCreated }: { onCreated: (d: Device) => void }) {
  const t = useTranslations("opSettings");
  const [label, setLabel] = useState("");
  const [serial, setSerial] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function create() {
    if (!label.trim()) return;
    setBusy(true);
    setErr(null);
    const res = await fetch("/api/operator/terminal-devices", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: label.trim(), serialNumber: serial.trim() }),
    });
    setBusy(false);
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.device) {
      setErr(t("datafonosAddFailed"));
      return;
    }
    onCreated(j.device as Device);
    setLabel("");
    setSerial("");
  }

  return (
    <div className="rounded-2xl border border-dashed border-op-border bg-op-surface p-5">
      <div className="font-mono text-[10px] tracking-[0.14em] uppercase text-op-muted mb-3">
        {t("datafonosAddTitle")}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <input
          type="text"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder={t("datafonosAddNamePlaceholder")}
          className="h-10 px-3 rounded-lg border border-op-border bg-op-bg text-sm focus:outline-none focus:border-terracotta"
        />
        <input
          type="text"
          value={serial}
          onChange={(e) => setSerial(e.target.value)}
          placeholder={t("datafonosSerialPlaceholder")}
          className="h-10 px-3 rounded-lg border border-op-border bg-op-bg text-sm font-mono focus:outline-none focus:border-terracotta"
        />
      </div>
      <p className="text-[11px] text-op-muted mt-2">{t("datafonosSerialHint")}</p>
      <div className="mt-3 flex items-center gap-3">
        <button
          type="button"
          onClick={create}
          disabled={busy || !label.trim()}
          className="mp-btn mp-btn--primary mp-btn--sm"
        >
          {busy ? t("datafonosAdding") : t("datafonosAddBtn")}
        </button>
        {err && <span className="text-xs text-danger">{err}</span>}
      </div>
    </div>
  );
}

function DeviceCard({
  device,
  onPatch,
}: {
  device: Device;
  onPatch: (next: Partial<Device>) => void;
}) {
  const t = useTranslations("opSettings");
  const locale = useLocale() as Locale;
  const [busy, setBusy] = useState(false);
  const [serial, setSerial] = useState(device.serialNumber ?? "");
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(
    null,
  );

  async function save(next: Partial<Device>) {
    setBusy(true);
    setMsg(null);
    const prev = { ...device };
    onPatch(next);
    const res = await fetch(`/api/operator/terminal-devices/${device.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(next),
    });
    setBusy(false);
    if (!res.ok) {
      onPatch(prev);
      setMsg({ kind: "error", text: t("datafonosSaveFailed") });
      return;
    }
    setMsg({ kind: "ok", text: t("datafonosSaved") });
  }

  return (
    <li className="rounded-2xl border border-op-border bg-op-surface p-5">
      <div className="flex items-start justify-between gap-3 mb-4 flex-wrap">
        <div className="min-w-0">
          <div className="font-display text-xl truncate">{device.label}</div>
          {device.lastSeenAt && (
            <div className="text-[11px] text-op-muted mt-0.5">
              {t("datafonosLastSeen", {
                date: formatDate(device.lastSeenAt, { locale }),
              })}
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={() => save({ active: !device.active })}
          disabled={busy}
          className={
            "h-8 px-3 rounded-full text-[11px] font-medium border " +
            (device.active
              ? "bg-ok/15 text-[#1E5339] border-ok/30"
              : "bg-paper text-op-muted border-op-border")
          }
        >
          {device.active ? t("datafonosActive") : t("datafonosInactive")}
        </button>
      </div>

      <div>
        <div className="font-mono text-[10px] tracking-[0.14em] uppercase text-op-muted mb-2">
          {t("datafonosSerialLabel")}
        </div>
        <input
          type="text"
          value={serial}
          onChange={(e) => setSerial(e.target.value)}
          onBlur={() => {
            const trimmed = serial.trim();
            if (trimmed !== (device.serialNumber ?? "")) {
              save({ serialNumber: trimmed || null });
            }
          }}
          placeholder={t("datafonosSerialPlaceholder")}
          disabled={busy}
          className="w-full h-10 px-3 rounded-lg border border-op-border bg-op-bg text-sm font-mono focus:outline-none focus:border-terracotta"
        />
        <p className="text-[11px] text-op-muted mt-2">
          {t("datafonosSerialHint")}
        </p>
      </div>

      {msg && (
        <div
          className={
            "mt-3 text-xs " +
            (msg.kind === "ok" ? "text-ok" : "text-danger")
          }
        >
          {msg.text}
        </div>
      )}
    </li>
  );
}