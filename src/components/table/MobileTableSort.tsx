"use client";

import { useTranslations } from "next-intl";
import { cycleTableSort, sortDirection, type TableSort } from "@/lib/tableSort";

export type MobileSortColumn<C extends string> = { key: C; label: string };

const HIDE: Record<"md" | "sm" | "3xl", string> = {
  md: "md:hidden",
  sm: "sm:hidden",
  "3xl": "@3xl:hidden",
};

/**
 * Control compacto de orden en móvil: misma fuente de verdad que los th
 * (ciclo asc → desc → default al pulsar dirección; columna nueva arranca en asc).
 */
export function MobileTableSort<C extends string>({
  sort,
  columns,
  onSortChange,
  className = "",
  hideAbove = "md",
}: {
  sort: TableSort<C>;
  columns: readonly MobileSortColumn<C>[];
  onSortChange: (next: TableSort<C>) => void;
  className?: string;
  /** Ancho a partir del cual la tabla de escritorio muestra th (oculta esta barra). */
  hideAbove?: "md" | "sm" | "3xl";
}) {
  const t = useTranslations("opErp");
  const activeKey = sort?.column ?? "";
  const dir = sort ? sortDirection(sort, sort.column) : null;
  const dirLabel =
    dir === "asc"
      ? t("sortDirAsc")
      : dir === "desc"
        ? t("sortDirDesc")
        : t("sortDirDefault");

  return (
    <div
      className={`flex flex-wrap items-stretch gap-2 rounded-2xl border border-op-border bg-op-surface p-3 mb-3 ${HIDE[hideAbove]} ${className}`.trim()}
      role="group"
      aria-label={t("tableSortMobileLabel")}
    >
      <label className="flex min-w-[10rem] flex-1 flex-col gap-1 text-[10px] font-mono uppercase tracking-wider text-op-muted">
        {t("tableSortMobileLabel")}
        <select
          value={activeKey}
          onChange={(e) => {
            const key = e.target.value as C | "";
            if (!key) onSortChange(null);
            else if (sort?.column === key) onSortChange({ column: key, dir: sort.dir });
            else onSortChange({ column: key, dir: "asc" });
          }}
          aria-label={t("tableSortMobileLabel")}
          className="min-h-11 w-full rounded-lg border border-op-border bg-op-bg px-3 text-sm normal-case tracking-normal text-op-text"
        >
          <option value="">{t("sortColumnDefault")}</option>
          {columns.map((c) => (
            <option key={c.key} value={c.key}>
              {c.label}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        disabled={!sort}
        onClick={() => {
          if (!sort) return;
          onSortChange(cycleTableSort(sort, sort.column));
        }}
        aria-label={sort ? t("tableSortCycleDir", { column: columns.find((c) => c.key === sort.column)?.label ?? "" }) : t("sortDirDefault")}
        className="min-h-11 min-w-[7rem] shrink-0 rounded-lg border border-op-border bg-op-bg px-3 text-sm font-medium disabled:opacity-40"
      >
        <span aria-hidden>{dir === "asc" ? "▲" : dir === "desc" ? "▼" : "↕"}</span>
        <span className="ml-1.5">{dirLabel}</span>
      </button>
    </div>
  );
}