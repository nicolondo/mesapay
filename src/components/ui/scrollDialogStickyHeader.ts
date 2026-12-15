/**
 * Cabeceras y pies fijos para diálogos desplazables.
 *
 * Patrón recomendado: el `role="dialog"` usa `scrollDialogShell` (columna sin scroll);
 * el cuerpo usa `scrollDialogBodyScroll` + padding; la cabecera `scrollDialogStickyHeader*`
 * va fuera del overflow (`shrink-0`, no `sticky` dentro del scroll).
 */

const HEADER_ROW =
  "shrink-0 z-20 flex items-start justify-between gap-3 border-b bg-op-surface";

const FOOTER_ROW = "shrink-0 z-20 border-t bg-op-surface";

/** Contenedor dialog: columna, altura acotada, sin scroll en la raíz. */
export const scrollDialogShell = "flex min-h-0 flex-col overflow-hidden";

/** Cuerpo desplazable (hermano de la cabecera, no hijo del scroll con sticky). */
export const scrollDialogBodyScroll = "flex-1 min-h-0 overflow-y-auto";

/** Padding del cuerpo (no usar en el mismo nodo que overflow-y-auto del dialog). */
export const scrollDialogScrollPadOp = "px-5 pb-5";
export const scrollDialogScrollPadOpSafe =
  "px-5 pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))] md:pb-5";
export const scrollDialogScrollPadOpSm6 = "px-5 pb-5 sm:px-6";
export const scrollDialogScrollPadOpSm6Safe =
  "px-5 pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))] md:pb-5 sm:px-6";
export const scrollDialogScrollPadPaper = "px-5 pb-5";
export const scrollDialogScrollPadPaperSafe = "px-5 pb-5 md:pb-5";
export const scrollDialogScrollPadOpP4 = "px-4 pb-4";

export const scrollDialogStickyHeaderOp =
  `${HEADER_ROW} rounded-t-3xl border-op-border px-5 pb-3 pt-5`;

export const scrollDialogStickyHeaderOpMb1 =
  `${HEADER_ROW} rounded-t-3xl border-op-border px-5 pb-3 pt-5 mb-1`;

export const scrollDialogStickyHeaderOpMb1Gap2 =
  `${HEADER_ROW} gap-2 rounded-t-3xl border-op-border px-5 pb-3 pt-5 mb-1`;

export const scrollDialogStickyHeaderOpMb3 =
  `${HEADER_ROW} rounded-t-3xl border-op-border px-5 pb-3 pt-5 mb-3`;

export const scrollDialogStickyHeaderOpMb2 =
  `${HEADER_ROW} rounded-t-3xl border-op-border px-5 pb-3 pt-5 mb-2`;

export const scrollDialogStickyHeaderOpSpaceYCenter =
  `shrink-0 z-20 flex items-center justify-between gap-3 border-b rounded-t-3xl border-op-border bg-op-surface px-5 pb-3 pt-5`;

export const scrollDialogStickyHeaderOpSpaceY =
  `${HEADER_ROW} rounded-t-3xl border-op-border px-5 pb-3 pt-5`;

export const scrollDialogStickyHeaderPaper =
  `shrink-0 z-20 flex items-start justify-between gap-3 border-b rounded-t-3xl border-hairline bg-paper px-5 pb-3 pt-5 mb-4`;

export const scrollDialogStickyHeaderPaperSpaceY =
  `shrink-0 z-20 flex items-start justify-between gap-3 border-b rounded-t-3xl border-hairline bg-paper px-5 pb-3 pt-5`;

export const scrollDialogStickyHeaderOpPt5 =
  `${HEADER_ROW} rounded-t-3xl border-op-border px-5 pb-3 pt-5 mb-1`;

export const scrollDialogStickyHeaderOpWide =
  `${HEADER_ROW} rounded-t-3xl border-op-border px-5 pb-3 pt-5 mb-4 sm:px-6`;

export const scrollDialogStickyHeaderOpP4 =
  `shrink-0 z-20 flex items-start justify-between gap-3 border-b rounded-t-2xl border-op-border bg-op-surface px-4 pb-3 pt-4 mb-4`;

export const scrollDialogStickyHeaderOpP4Wrap =
  `shrink-0 z-20 flex flex-wrap items-start justify-between gap-3 border-b rounded-t-2xl border-op-border bg-op-surface px-4 pb-3 pt-4`;

export const scrollDialogStickyHeaderNestedPaper =
  `sticky top-0 z-20 flex items-start justify-between gap-3 border-b rounded-t-3xl border-hairline bg-paper p-5 pb-3`;

export const scrollDialogStickyHeaderNestedOp =
  `sticky top-0 z-20 flex items-start justify-between gap-3 border-b border-op-border bg-op-surface px-5 pt-5 pb-4`;

export const scrollDialogStickyHeaderNestedBone =
  `sticky top-0 z-20 flex items-start justify-between gap-3 border-b rounded-t-3xl border-hairline bg-bone p-5 pb-3`;

export const scrollDialogStickyHeaderNestedBoneCenter =
  `sticky top-0 z-20 flex items-center justify-between gap-3 border-b rounded-t-3xl border-hairline bg-bone p-5 pb-3`;

export const scrollDialogStickyCloseRailPaper =
  `shrink-0 z-20 flex justify-end border-b border-hairline bg-paper px-5 pt-3 pb-1 sm:px-6 rounded-t-3xl`;

export const scrollDialogStickyHeaderCrm =
  "sticky top-0 z-20 flex items-center justify-between shrink-0 border-b border-op-border bg-op-surface px-4 py-3";

/** Pie de acciones al final del cuerpo scroll (gastos): sticky bottom dentro del cuerpo. */
export const scrollDialogStickyFooterOp =
  `sticky bottom-0 z-20 -mx-5 sm:-mx-6 px-5 sm:px-6 pt-3 mt-1 border-op-border bg-op-surface border-t`;