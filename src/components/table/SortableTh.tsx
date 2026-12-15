"use client";

// Encabezados que ordenan la lista al tocarlos (asc → desc → orden por defecto).
//
//  · `SortableTh`: dentro de un <table> real. El <th> lleva `aria-sort` y
//    adentro un <button> (teclado: Tab + Enter/Espacio) cuyo nombre dice la
//    columna y lo que hará el próximo toque.
//  · `SortHeaderButton`: para listas en grid/flex que NO son tablas (gastos,
//    plan de cuentas). No usa `columnheader` (sería un rol huérfano sin
//    `table`): son botones dentro de un `role="group"` que pone el padre, y
//    el estado va en el nombre accesible.
//
// Alineación: el botón ocupa la celda y alinea su contenido con la columna
// (números a la derecha). Una sola clase de `justify-*` por botón.
import { useTranslations } from "next-intl";
import { sortDirection, type SortDir, type TableSort } from "@/lib/tableSort";

export type SortAlign = "left" | "right" | "center";

const BTN_BASE =
  "group inline-flex min-h-11 w-full items-center gap-1 py-2 -my-2 uppercase hover:text-op-text focus-visible:outline-2 focus-visible:outline-offset-2";

const JUSTIFY: Record<SortAlign, string> = {
  left: "justify-start text-left",
  right: "justify-end text-right",
  center: "justify-center text-center",
};

const TEXT_ALIGN: Record<SortAlign, string> = {
  left: "text-left",
  right: "text-right",
  center: "text-center",
};

function useSortLabel(label: string, dir: SortDir | null) {
  const t = useTranslations("opErp");
  return dir === "asc"
    ? t("tableSortByAsc", { column: label })
    : dir === "desc"
      ? t("tableSortByDesc", { column: label })
      : t("tableSortBy", { column: label });
}

/**
 * Rótulo + flecha. La flecha va en posición absoluta, pegada al rótulo por
 * el lado opuesto a la alineación (dentro del relleno de la celda): así el
 * encabezado mide lo mismo que su texto y la tabla no se ensancha por tener
 * orden. Activa en el color del texto; inactiva, insinuada al pasar el ratón
 * o con foco.
 */
function LabelWithGlyph({ label, dir, align }: { label: string; dir: SortDir | null; align: SortAlign }) {
  const side = align === "right" ? "right-full mr-1" : "left-full ml-1";
  return (
    <span className="relative">
      <span>{label}</span>
      <span
        aria-hidden
        className={
          `absolute top-1/2 -translate-y-1/2 ${side} text-[0.9em] leading-none ` +
          (dir ? "text-op-text" : "opacity-0 group-hover:opacity-50 group-focus-visible:opacity-50")
        }
      >
        {dir === "asc" ? "▲" : dir === "desc" ? "▼" : "↕"}
      </span>
    </span>
  );
}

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
  align?: SortAlign;
  className?: string;
  scope?: "col" | "row";
}) {
  const dir = sortDirection(sort, column);
  const ariaSort = dir === "asc" ? "ascending" : dir === "desc" ? "descending" : "none";
  const ariaLabel = useSortLabel(label, dir);
  return (
    <th scope={scope} aria-sort={ariaSort} className={`${TEXT_ALIGN[align]} ${className}`.trim()}>
      <button
        type="button"
        onClick={() => onSort(column)}
        aria-label={ariaLabel}
        className={`${BTN_BASE} ${JUSTIFY[align]}`}
      >
        <LabelWithGlyph label={label} dir={dir} align={align} />
      </button>
    </th>
  );
}

const CHIP =
  "group inline-flex min-h-11 items-center gap-1 rounded-full border px-3 font-mono text-[10px] uppercase tracking-wider focus-visible:outline-2 focus-visible:outline-offset-2";

/**
 * Botón de orden para listas en grid/flex (ver arriba). `variant="chip"`:
 * botón suelto para una barra «Ordenar por» (listas en árbol, sin columnas).
 */
export function SortHeaderButton<C extends string>({
  column,
  label,
  sort,
  onSort,
  align = "left",
  variant = "header",
  className = "",
}: {
  column: C;
  label: string;
  sort: TableSort<C>;
  onSort: (column: C) => void;
  align?: SortAlign;
  variant?: "header" | "chip";
  className?: string;
}) {
  const dir = sortDirection(sort, column);
  const ariaLabel = useSortLabel(label, dir);
  const look =
    variant === "chip"
      ? `${CHIP} ${dir ? "border-op-text/40 bg-op-bg text-op-text" : "border-op-border text-op-muted hover:text-op-text"}`
      : `${BTN_BASE} ${JUSTIFY[align]}`;
  return (
    <button
      type="button"
      onClick={() => onSort(column)}
      aria-label={ariaLabel}
      className={`${look} ${className}`.trim()}
    >
      {variant === "chip" ? (
        <>
          <span>{label}</span>
          {dir && (
            <span aria-hidden className="text-[0.9em] leading-none">
              {dir === "asc" ? "▲" : "▼"}
            </span>
          )}
        </>
      ) : (
        <LabelWithGlyph label={label} dir={dir} align={align} />
      )}
    </button>
  );
}
