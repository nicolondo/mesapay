"use client";

import { useTranslations } from "next-intl";
import { sortDirection, type SortDir, type TableSort } from "@/lib/tableSort";

const thBtn =
  "inline-flex min-h-11 w-full items-center justify-start gap-1 px-0 py-2 -my-2 hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 uppercase font-inherit";

type Align = "left" | "right" | "center";

export function SortableTh<C extends string>({
  column,
  label,
  sort,
  onSort,
  align = "left",
  className = "",
  scope = "col",
}: {
  column: C;
  label: string;
  sort: TableSort<C>;
  onSort: (column: C) => void;
  align?: Align;
  className?: string;
  scope?: "col" | "row";
}) {
  const t = useTranslations("opErp");
  const dir: SortDir | null = sortDirection(sort, column);
  const ariaSort = dir === "asc" ? "ascending" : dir === "desc" ? "descending" : "none";
  const alignCls =
    align === "right" ? "text-right" : align === "center" ? "text-center" : "text-left";
  const justify = align === "right" ? "justify-end" : align === "center" ? "justify-center" : "justify-start";
  const ariaLabel =
    dir === "asc"
      ? t("tableSortByAsc", { column: label })
      : dir === "desc"
        ? t("tableSortByDesc", { column: label })
        : t("tableSortBy", { column: label });

  return (
    <th scope={scope} aria-sort={ariaSort} className={`${alignCls} ${className}`.trim()}>
      <button type="button" onClick={() => onSort(column)} aria-label={ariaLabel} className={`${thBtn} ${justify}`}>
        {label}
        <span aria-hidden className={dir ? "text-op-text" : "opacity-0"}>
          {dir === "asc" ? "▲" : dir === "desc" ? "▼" : "↕"}
        </span>
      </button>
    </th>
  );
}

/** Encabezado ordenable en layout grid/flex (p. ej. lista de gastos). */
export function SortableHeaderCell<C extends string>({
  column,
  label,
  sort,
  onSort,
  className = "",
}: {
  column: C;
  label: string;
  sort: TableSort<C>;
  onSort: (column: C) => void;
  className?: string;
}) {
  const t = useTranslations("opErp");
  const dir: SortDir | null = sortDirection(sort, column);
  const ariaSort = dir === "asc" ? "ascending" : dir === "desc" ? "descending" : "none";
  const ariaLabel =
    dir === "asc"
      ? t("tableSortByAsc", { column: label })
      : dir === "desc"
        ? t("tableSortByDesc", { column: label })
        : t("tableSortBy", { column: label });

  return (
    <span role="columnheader" aria-sort={ariaSort} className={className}>
      <button
        type="button"
        onClick={() => onSort(column)}
        aria-label={ariaLabel}
        className="inline-flex min-h-11 w-full items-center gap-1 uppercase font-inherit hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2"
      >
        {label}
        <span aria-hidden className={dir ? "" : "opacity-0"}>
          {dir === "asc" ? "▲" : dir === "desc" ? "▼" : "↕"}
        </span>
      </button>
    </span>
  );
}