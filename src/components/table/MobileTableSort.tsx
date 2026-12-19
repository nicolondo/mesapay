"use client";

// «Ordenar por» del celular: la misma fuente de verdad que los encabezados
// de escritorio. Elegir una columna ordena ascendente; el botón de al lado
// alterna ascendente → descendente → orden por defecto (como tocar el
// encabezado tres veces).
//
// Va DEBAJO del título de su tabla y ofrece solo las columnas que se ven en
// el celular (el que lo usa pasa esa lista). El selector ocupa todo el ancho
// que queda y el botón de dirección es un cuadrado de 44 px, así «Orden por
// defecto» cabe completo a 390 px. La dirección activa se lee en el rótulo.
import { useId } from "react";
import { useTranslations } from "next-intl";
import { cycleTableSort, type TableSort } from "@/lib/tableSort";

export type MobileSortColumn<C extends string> = { key: C; label: string };

const HIDE: Record<"md" | "sm" | "3xl", string> = {
  md: "md:hidden",
  sm: "sm:hidden",
  "3xl": "@3xl:hidden",
};

const VARIANT = {
  /** Franja dentro de la tarjeta de la tabla, bajo su título. */
  bar: "border-b border-op-border bg-op-bg/40 px-4 py-3",
  /** Caja propia, para listas sin tarjeta con título. */
  box: "rounded-2xl border border-op-border bg-op-surface px-3 py-3",
} as const;

export function MobileTableSort<C extends string>({
  sort,
  columns,
  onSortChange,
  className = "",
  hideAbove = "md",
  variant = "bar",
}: {
  sort: TableSort<C>;
  /** Solo las columnas visibles en el celular. */
  columns: readonly MobileSortColumn<C>[];
  onSortChange: (next: TableSort<C>) => void;
  className?: string;
  /** Ancho desde el que se ven los encabezados ordenables (y esta barra se oculta). */
  hideAbove?: "md" | "sm" | "3xl";
  variant?: keyof typeof VARIANT;
}) {
  const t = useTranslations("opErp");
  const id = useId();
  // Un orden por una columna que aquí no se ofrece se muestra como «por defecto».
  const active = sort && columns.some((c) => c.key === sort.column) ? sort : null;
  const dirLabel = active?.dir === "asc" ? t("sortDirAsc") : active?.dir === "desc" ? t("sortDirDesc") : null;
  const activeLabel = active ? (columns.find((c) => c.key === active.column)?.label ?? "") : "";

  return (
    <div
      role="group"
      aria-labelledby={`${id}-label`}
      className={`${VARIANT[variant]} ${HIDE[hideAbove]} ${className}`.trim()}
    >
      <label
        id={`${id}-label`}
        htmlFor={`${id}-select`}
        className="mb-1 block font-mono text-[10px] uppercase tracking-wider text-op-muted"
      >
        {t("tableSortMobileLabel")}
        {dirLabel && <span className="normal-case tracking-normal">{` · ${dirLabel}`}</span>}
      </label>
      <div className="flex items-stretch gap-2">
        <select
          id={`${id}-select`}
          value={active?.column ?? ""}
          onChange={(e) => {
            const key = e.target.value as C | "";
            if (!key) onSortChange(null);
            else if (active?.column === key) onSortChange(active);
            else onSortChange({ column: key, dir: "asc" });
          }}
          className="min-h-11 min-w-0 flex-1 rounded-lg border border-op-border bg-op-bg pl-3 pr-8 text-sm text-op-text"
        >
          <option value="">{t("sortColumnDefault")}</option>
          {columns.map((c) => (
            <option key={c.key} value={c.key}>
              {c.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          disabled={!active}
          onClick={() => {
            if (active) onSortChange(cycleTableSort(active, active.column));
          }}
          aria-label={active ? t("tableSortCycleDir", { column: activeLabel }) : t("sortDirDefault")}
          className="inline-flex min-h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-op-border bg-op-bg text-base disabled:opacity-40"
        >
          <span aria-hidden>{active?.dir === "asc" ? "▲" : active?.dir === "desc" ? "▼" : "↕"}</span>
        </button>
      </div>
    </div>
  );
}
