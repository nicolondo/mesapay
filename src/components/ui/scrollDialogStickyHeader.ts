/**
 * Cabeceras sticky para diálogos/hojas cuyo `role="dialog"` tiene
 * `overflow-y-auto`: el título y el botón ✕ quedan visibles al desplazar.
 */

const STICKY_ROW =
  "sticky top-0 z-10 flex items-start justify-between gap-3 border-b rounded-t-3xl";

/** Contenedor con `p-5` y scroll en el propio diálogo. */
export const scrollDialogStickyHeaderOp =
  `${STICKY_ROW} -mx-5 -mt-5 mb-4 border-op-border bg-op-surface px-5 pb-3 pt-5`;

export const scrollDialogStickyHeaderOpMb1 =
  `${STICKY_ROW} -mx-5 -mt-5 mb-1 border-op-border bg-op-surface px-5 pb-3 pt-5`;

export const scrollDialogStickyHeaderOpMb1Gap2 =
  `${STICKY_ROW} -mx-5 -mt-5 mb-1 gap-2 border-op-border bg-op-surface px-5 pb-3 pt-5`;

export const scrollDialogStickyHeaderOpMb3 =
  `${STICKY_ROW} -mx-5 -mt-5 mb-3 border-op-border bg-op-surface px-5 pb-3 pt-5`;

export const scrollDialogStickyHeaderOpMb2 =
  `${STICKY_ROW} -mx-5 -mt-5 mb-2 border-op-border bg-op-surface px-5 pb-3 pt-5`;

export const scrollDialogStickyHeaderOpSpaceYCenter =
  "sticky top-0 z-10 flex items-center justify-between gap-3 border-b rounded-t-3xl -mx-5 -mt-5 border-op-border bg-op-surface px-5 pb-3 pt-5";

/** Sin margen inferior extra (contenedor con `space-y-*`). */
export const scrollDialogStickyHeaderOpSpaceY =
  `${STICKY_ROW} -mx-5 -mt-5 border-op-border bg-op-surface px-5 pb-3 pt-5`;

export const scrollDialogStickyHeaderPaper =
  `${STICKY_ROW} -mx-5 -mt-5 mb-4 border-hairline bg-paper px-5 pb-3 pt-5`;

export const scrollDialogStickyHeaderPaperSpaceY =
  `${STICKY_ROW} -mx-5 -mt-5 border-hairline bg-paper px-5 pb-3 pt-5`;

/** Contenedor con `px-5 pt-5` (sin `p-5` completo). */
export const scrollDialogStickyHeaderOpPt5 =
  `${STICKY_ROW} -mx-5 -mt-5 mb-1 border-op-border bg-op-surface px-5 pb-3 pt-5`;

/** Contenedor con `px-5 pt-5 sm:px-6`. */
export const scrollDialogStickyHeaderOpWide =
  `${STICKY_ROW} -mx-5 -mt-5 mb-4 border-op-border bg-op-surface px-5 pb-3 pt-5 sm:-mx-6 sm:px-6`;

/** Contenedor con `p-4`. */
export const scrollDialogStickyHeaderOpP4 =
  `${STICKY_ROW} -mx-4 -mt-4 mb-4 border-op-border bg-op-surface px-4 pb-3 pt-4 rounded-t-2xl`;

export const scrollDialogStickyHeaderOpP4Wrap =
  "sticky top-0 z-10 flex flex-wrap items-start justify-between gap-3 border-b rounded-t-2xl -mx-4 -mt-4 border-op-border bg-op-surface px-4 pb-3 pt-4";

/** Cabecera con padding propio (sin `p-*` en el contenedor scroll). */
export const scrollDialogStickyHeaderNestedPaper =
  `${STICKY_ROW} border-hairline bg-paper p-5 pb-3`;

export const scrollDialogStickyHeaderNestedOp =
  `${STICKY_ROW} border-op-border bg-op-surface px-5 pt-5 pb-4`;

export const scrollDialogStickyHeaderNestedBone =
  `${STICKY_ROW} border-hairline bg-bone p-5 pb-3`;

export const scrollDialogStickyHeaderNestedBoneCenter =
  "sticky top-0 z-10 flex items-center justify-between gap-3 border-b rounded-t-3xl border-hairline bg-bone p-5 pb-3";

/** Rail para un botón ✕ absoluto que debe quedar fijo al desplazar. */
export const scrollDialogStickyCloseRailPaper =
  "sticky top-0 z-10 flex justify-end border-b border-hairline bg-paper px-5 pt-3 pb-1 sm:px-6 rounded-t-3xl";

/** Hojas CRM con `overflow-y-auto` en `SheetContent`. */
export const scrollDialogStickyHeaderCrm =
  "sticky top-0 z-10 flex items-center justify-between shrink-0 border-b border-op-border bg-op-surface px-4 py-3";