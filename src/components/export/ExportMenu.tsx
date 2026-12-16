"use client";

// «Exportar» de contabilidad: un botón con un menú de dos formatos, Excel
// (.xlsx) y PDF. Reemplaza los «Exportar CSV». Descarga con `fetch` (no un
// enlace suelto) para poder decir qué pasó si el reporte es demasiado grande
// o el servidor falla, en vez de dejar al usuario frente a un JSON.
//
// Teclado (patrón de botón de menú, como `SplitDownload`): Enter, Espacio o
// flecha abajo abren y enfocan el primer formato; flechas, Inicio y Fin
// mueven el foco; Esc cierra y devuelve el foco al botón; Tab o un toque
// afuera cierran. Ítems de 44 px de alto (táctil).
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useTranslations } from "next-intl";
import type { ExportFormat } from "@/lib/export/reportDoc";

const FORMATS: ExportFormat[] = ["xlsx", "pdf"];

/** `?format=` agregado (o reemplazado) a la URL de exportación del reporte. */
export function withExportFormat(href: string, format: ExportFormat): string {
  const [path, query = ""] = href.split("?");
  const sp = new URLSearchParams(query);
  sp.set("format", format);
  return `${path}?${sp.toString()}`;
}

/** Nombre del archivo desde `Content-Disposition` (o uno de respaldo). */
export function filenameFrom(header: string | null, fallback: string): string {
  const m = header ? /filename="([^"]+)"/.exec(header) : null;
  return m?.[1] ?? fallback;
}

export function ExportMenu({
  href,
  align = "end",
  className = "",
  title,
}: {
  /** URL de exportación del reporte con los filtros y el orden de la pantalla (sin `format`). */
  href: string;
  /**
   * Borde del botón con el que se alinea el menú. Si así no cabe en la
   * pantalla (botón a la izquierda en el celular), se abre hacia el otro lado.
   */
  align?: "start" | "end";
  className?: string;
  /** Ayuda corta del botón (tooltip), p. ej. «Descarga la lista tal como la ves». */
  title?: string;
}) {
  const t = useTranslations("accountingExport");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<ExportFormat | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [side, setSide] = useState<"start" | "end">(align);
  const rootRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const errorId = useId();

  /** Ancho mínimo del menú (`min-w-[12rem]`) y margen con el borde de la pantalla. */
  const MENU_MIN_PX = 192;
  const EDGE_PX = 8;

  // Al abrir se decide el lado: el pedido, salvo que así el menú se salga
  // de la pantalla (botón a la izquierda en el celular) → el otro.
  function openMenu() {
    const r = toggleRef.current?.getBoundingClientRect();
    let next = align;
    if (r && align === "end" && r.right - MENU_MIN_PX < EDGE_PX) next = "start";
    else if (r && align === "start" && r.left + MENU_MIN_PX > window.innerWidth - EDGE_PX) next = "end";
    setSide(next);
    setOpen(true);
  }

  const items = () => Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);

  useEffect(() => {
    if (!open) return;
    items()[0]?.focus();
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!open) return;
    const list = items();
    const i = list.indexOf(document.activeElement as HTMLElement);
    const focusAt = (n: number) => list[(n + list.length) % list.length]?.focus();
    if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
      toggleRef.current?.focus();
    } else if (e.key === "Tab") setOpen(false);
    else if (e.key === "ArrowDown") {
      e.preventDefault();
      focusAt(i + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      focusAt(i - 1);
    } else if (e.key === "Home") {
      e.preventDefault();
      focusAt(0);
    } else if (e.key === "End") {
      e.preventDefault();
      focusAt(list.length - 1);
    }
  };

  async function download(format: ExportFormat) {
    setOpen(false);
    setError(null);
    setBusy(format);
    try {
      const res = await fetch(withExportFormat(href, format), { credentials: "same-origin" });
      if (!res.ok) {
        setError(res.status === 413 ? t("errTooLarge", { format: t(format) }) : t("errFailed"));
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filenameFrom(res.headers.get("content-disposition"), `reporte.${format}`);
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch {
      setError(t("errFailed"));
    } finally {
      setBusy(null);
      toggleRef.current?.focus();
    }
  }

  return (
    <div ref={rootRef} className={`relative inline-flex flex-col no-print ${className}`.trim()} onKeyDown={onKeyDown}>
      <button
        ref={toggleRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-describedby={error ? errorId : undefined}
        aria-busy={busy !== null || undefined}
        title={title}
        disabled={busy !== null}
        onClick={() => (open ? setOpen(false) : openMenu())}
        onKeyDown={(e) => {
          if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault();
            openMenu();
          }
        }}
        className="mp-btn mp-btn--secondary inline-flex min-h-11 items-center gap-1.5 px-4"
      >
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M8 2.5v8M4.5 7 8 10.5 11.5 7M3 13.5h10" />
        </svg>
        <span>{busy ? t("preparing") : t("export")}</span>
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className={"transition-transform " + (open ? "rotate-180" : "")} aria-hidden>
          <path d="M3 4.5 6 7.5 9 4.5" />
        </svg>
      </button>
      {open && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={t("menuLabel")}
          className={`absolute top-full z-30 mt-1 min-w-[12rem] overflow-hidden rounded-xl border border-op-border bg-op-surface py-1 shadow-lg ${side === "end" ? "right-0" : "left-0"}`}
        >
          {FORMATS.map((format) => (
            <button
              key={format}
              type="button"
              role="menuitem"
              tabIndex={-1}
              onClick={() => void download(format)}
              className="flex min-h-11 w-full items-center px-4 text-left text-sm hover:bg-op-bg focus:bg-op-bg focus:outline-none"
            >
              {t(format === "xlsx" ? "excel" : "pdf")}
            </button>
          ))}
        </div>
      )}
      {error && (
        <p id={errorId} role="alert" className="mt-1 max-w-[16rem] text-xs text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
