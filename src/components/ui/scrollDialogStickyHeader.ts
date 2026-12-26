/**
 * Cabeceras y pies fijos para popups cuyo contenido se desplaza.
 *
 * Patrón (columna): la raíz del popup es `flex flex-col overflow-hidden` con su
 * `max-h-[…dvh]` (o `scrollDialogShell`); la cabecera `scrollDialogStickyHeader*`
 * va FUERA del área que desplaza (`shrink-0`) y el cuerpo es su hermano con
 * `scrollDialogBodyScroll` + padding. Así la ✕ no se va con el scroll y el
 * contenido nunca asoma por encima de la cabecera.
 *
 * Las variantes `Nested*` y `Crm` son `sticky top-0` para popups cuya raíz
 * sigue desplazando: sólo valen si la raíz no tiene padding superior ni
 * lateral (si no, el contenido asoma por encima o a los lados).
 *
 * `scrollDialogStickyHeader.guard.test.ts` rompe si un botón de cierre queda
 * dentro de un área con scroll sin ancestro sticky.
 */

const HEADER_ROW =
  "shrink-0 z-20 flex items-start justify-between gap-3 border-b bg-op-surface";

/** Contenedor dialog: columna, altura acotada, sin scroll en la raíz. */
export const scrollDialogShell = "flex min-h-0 flex-col overflow-hidden";

/** Cuerpo desplazable (hermano de la cabecera, no hijo del scroll con sticky). */
export const scrollDialogBodyScroll = "flex-1 min-h-0 overflow-y-auto";

/**
 * Relleno del cuerpo. Sin pie `sticky bottom-0`: con pie fijo, el relleno de
 * abajo va en el pie (si no, el contenido asoma por debajo de él).
 */
export const scrollDialogScrollPadOp = "px-5 pt-4 pb-5";

export const scrollDialogStickyHeaderOp =
  `${HEADER_ROW} rounded-t-3xl border-op-border px-5 pb-3 pt-5`;


export const scrollDialogStickyHeaderOpGap2 =
  `${HEADER_ROW} gap-2 rounded-t-3xl border-op-border px-5 pb-3 pt-5`;



export const scrollDialogStickyHeaderOpSpaceYCenter =
  `shrink-0 z-20 flex items-center justify-between gap-3 border-b rounded-t-3xl border-op-border bg-op-surface px-5 pb-3 pt-5`;

export const scrollDialogStickyHeaderPaperSpaceY =
  `shrink-0 z-20 flex items-start justify-between gap-3 border-b rounded-t-3xl border-hairline bg-paper px-5 pb-3 pt-5`;


export const scrollDialogStickyHeaderOpWide =
  `${HEADER_ROW} rounded-t-3xl border-op-border px-5 pb-3 pt-5 sm:px-6`;

export const scrollDialogStickyHeaderOpP4Wrap =
  `shrink-0 z-20 flex flex-wrap items-start justify-between gap-3 border-b rounded-t-2xl border-op-border bg-op-surface px-4 pb-3 pt-4`;

export const scrollDialogStickyHeaderNestedPaper =
  `sticky top-0 z-20 flex items-start justify-between gap-3 border-b rounded-t-3xl border-hairline bg-paper p-5 pb-3`;

export const scrollDialogStickyHeaderNestedOp =
  `sticky top-0 z-20 flex items-start justify-between gap-3 border-b border-op-border bg-op-surface px-5 pt-5 pb-4`;

export const scrollDialogStickyHeaderNestedBoneCenter =
  `sticky top-0 z-20 flex items-center justify-between gap-3 border-b rounded-t-3xl border-hairline bg-bone p-5 pb-3`;

export const scrollDialogStickyCloseRailPaper =
  `shrink-0 z-20 flex justify-end border-b border-hairline bg-paper px-5 pt-3 pb-1 sm:px-6 rounded-t-3xl`;

export const scrollDialogStickyHeaderCrm =
  "sticky top-0 z-20 flex items-center justify-between shrink-0 border-b border-op-border bg-op-surface px-4 py-3";

/** Pie de acciones al final del cuerpo scroll (gastos): sticky bottom dentro del cuerpo. */
export const scrollDialogStickyFooterOp =
  `sticky bottom-0 z-20 -mx-5 sm:-mx-6 px-5 sm:px-6 pt-3 mt-1 border-op-border bg-op-surface border-t`;

/**
 * Cabecera baja (~56 px) para popups de trabajo largo en pantallas bajas: el
 * título, acciones de la vista y la ✕ en una franja; en el celular lo que no
 * cabe baja a una segunda fila.
 */
export const scrollDialogStickyHeaderOpCompact =
  `shrink-0 z-20 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b rounded-t-3xl border-op-border bg-op-surface px-4 py-1.5 md:px-5`;
