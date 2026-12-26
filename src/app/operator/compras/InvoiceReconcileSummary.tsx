"use client";

// «Factura vs MESAPAY»: cada renglón del pie de la factura frente a lo que
// se va a guardar, con ✓ o la diferencia exacta. Vive en el pie fijo de la
// revisión, que en una pantalla baja es UNA franja: el estado en una línea
// (cuadra / por revisar, total de la factura, total MESAPAY y diferencia) y
// «Ver detalle» despliega la tabla completa (en escritorio, una tabla
// horizontal de tres filas; en el celular, un renglón por concepto). Si algo
// no cuadra (o una columna de impuesto no se pudo comprobar), guardar exige
// marcar la casilla: nunca se da por buena en silencio.
//
// Con retenciones: «Total factura» (antes de retenciones) − «Retenciones que
// practicas» = «Neto a pagar al proveedor». El total impreso se compara en la
// fila con la que cuadra (la factura electrónica lo trae antes de las
// retenciones; algunos proveedores, ya restadas), así la retención nunca se
// ve restada dos veces.
import type { RefObject } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@/i18n/config";
import { formatMoney } from "@/lib/format";
import type { ReconcileRow, ReconcileRowKey } from "@/lib/erp/invoiceReconcile";
import { useMediaQuery } from "./oc/useMediaQuery";

const ROW_LABEL: Record<ReconcileRowKey, string> = {
  subtotal: "subtotalLabel",
  discount: "discountLabel",
  iva: "taxLabel",
  consumo: "invRecConsumo",
  adjustment: "invRecAdjustment",
  total: "invRecInvoiceTotal",
  retentions: "invRecRetentions",
  payable: "invRecNetPayable",
};
/** Totales: en negrita. Las de después del total de la factura, separadas. */
const EMPHASIS = new Set<ReconcileRowKey>(["total", "payable"]);
const AFTER_TOTAL = new Set<ReconcileRowKey>(["retentions", "payable"]);
export const RECONCILE_DETAIL_ID = "inv-reconcile-detail";

function useAmounts(currency: string) {
  const locale = useLocale() as Locale;
  // Cents are shown only when the amount has them (a rounding of $0,32 must
  // never read as "$0").
  const money = (cents: number) => formatMoney(cents, { currency, locale, fractionDigits: "auto" });
  const signed = (cents: number) => `${cents > 0 ? "+" : "−"} ${money(Math.abs(cents))}`;
  // Las retenciones se muestran con «−»: es la única resta entre el total de
  // la factura y el neto a pagar.
  const amount = (row: ReconcileRow, cents: number) => cents === 0 ? money(cents)
    : row.key === "adjustment" ? signed(cents) : row.key === "retentions" ? `− ${money(Math.abs(cents))}` : money(cents);
  return { money, signed, amount };
}

/** El total impreso con el que se compara (antes o después de retenciones). */
function comparedTotal(rows: ReconcileRow[]): ReconcileRow | null {
  return rows.find(row => row.key === "total" && row.printedCents != null)
    ?? rows.find(row => row.key === "payable" && row.printedCents != null)
    ?? null;
}

/**
 * La franja: «Factura vs MESAPAY · Por revisar · Factura $X · MESAPAY $Y ·
 * Diferencia −$Z · Ver detalle», en una línea en escritorio.
 */
export function InvoiceReconcileStatus({
  rows, currency, needsAck, reasons, expanded, onToggle, roundingSuggestion, onUseRounding,
}: {
  rows: ReconcileRow[];
  currency: string;
  needsAck: boolean;
  /** Motivos (ya traducidos) por los que queda por revisar: al pasar el ratón por el chip. */
  reasons: string[];
  expanded: boolean;
  onToggle: () => void;
  /** Diferencia del total que cabe como ajuste al peso (null si no aplica). */
  roundingSuggestion: number | null;
  onUseRounding: () => void;
}) {
  const t = useTranslations("opErp");
  const { money, signed } = useAmounts(currency);
  const compared = comparedTotal(rows);
  const gross = rows.find(row => row.key === "total") ?? rows.find(row => row.key === "payable");
  const diff = compared ? compared.computedCents - compared.printedCents! : 0;
  const otherDiffs = rows.filter(row => row !== compared && row.diffCents != null && row.diffCents !== 0).length;
  // Solo con retenciones de verdad (no en $0) importa qué total se compara.
  const hasRetentions = rows.some(row => row.key === "retentions" && ((row.printedCents ?? 0) !== 0 || row.computedCents !== 0));
  const nowrap = "whitespace-nowrap";
  return (
    <div data-testid="invoice-reconcile-status" className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs tabular-nums">
      {/* Por debajo de 768 px la franja cabe en menos líneas sin el rótulo
          (el lector de pantalla lo sigue leyendo). */}
      <h3 id="inv-reconcile-title" className={"max-md:sr-only font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted " + nowrap}>
        {t("invRecTitle")}
      </h3>
      {needsAck ? (
        // Accionable (toque o teclado): abre el detalle con los motivos.
        <button type="button" onClick={onToggle} aria-expanded={expanded} aria-controls={RECONCILE_DETAIL_ID}
          title={reasons.join(" · ") || undefined}
          className={"px-2 min-h-6 inline-flex items-center rounded-full text-[11px] font-medium bg-op-warn/15 text-op-warn " + nowrap}>
          {t("invRecPending")}
        </button>
      ) : compared && (
        <span className={"px-2 min-h-6 inline-flex items-center rounded-full text-[11px] font-medium bg-[#2E7D32]/15 text-[#2E7D32] " + nowrap}>
          {t("invRecAllMatch")}
        </span>
      )}
      {compared && hasRetentions && (
        // Con retenciones: qué total se compara (antes o después de restarlas).
        <span className={"text-op-muted " + nowrap}>{t("invRecComparing", { label: t(ROW_LABEL[compared.key]) })}</span>
      )}
      {compared ? (
        <>
          <span className={"text-op-muted " + nowrap}>
            {t("invRecInvoice")} <span className="text-op-text">{money(compared.printedCents!)}</span>
          </span>
          <span className={nowrap}>
            {t("invRecMesapay")} <span className="font-semibold">{money(compared.computedCents)}</span>
            {diff === 0 && <span className="ml-1 text-[#2E7D32]" aria-label={t("invRecMatchesAria")}>{"✓"}</span>}
          </span>
          {diff !== 0 && (
            <span className={"font-medium text-terracotta " + nowrap}>{t("invRecDifferenceRow")} {signed(diff)}</span>
          )}
        </>
      ) : (
        <>
          {gross && (
            <span className={nowrap}>
              {t("invRecMesapay")} <span className="font-semibold">{money(gross.computedCents)}</span>
            </span>
          )}
          <span className={"text-op-muted " + nowrap}>{t("invRecNoPrintedShort")}</span>
        </>
      )}
      {otherDiffs > 0 && <span className={"text-op-warn " + nowrap}>{t("invRecRowsDiffer", { count: otherDiffs })}</span>}
      {roundingSuggestion != null && (
        <button type="button" onClick={onUseRounding} className="text-[11px] font-medium text-terracotta hover:underline min-h-[28px]">
          {t("invRecUseRounding", { amount: signed(roundingSuggestion) })}
        </button>
      )}
      <button type="button" onClick={onToggle} aria-expanded={expanded} aria-controls={RECONCILE_DETAIL_ID}
        className={"min-h-[28px] text-[11px] font-medium text-op-muted hover:text-op-text underline underline-offset-2 decoration-op-border " + nowrap}>
        {t(expanded ? "invRecHideDetail" : "invRecShowDetail")}
      </button>
    </div>
  );
}

/** La tabla completa «Factura vs MESAPAY» con sus notas y motivos. */
export function InvoiceReconcileDetail({
  rows, currency, reasons, adjustmentCents, onClearRounding,
}: {
  rows: ReconcileRow[];
  currency: string;
  /** Motivos (ya traducidos) por los que la factura queda por revisar. */
  reasons: string[];
  adjustmentCents: number;
  onClearRounding: () => void;
}) {
  const t = useTranslations("opErp");
  const wide = useMediaQuery("(min-width: 768px)");
  const { signed, amount } = useAmounts(currency);
  const printedTotal = rows.find(row => row.key === "total")?.printedCents
    ?? rows.find(row => row.key === "payable")?.printedCents ?? null;
  const hasRetentions = rows.some(row => row.key === "payable");
  // A qué total se parece el impreso: antes o después de las retenciones.
  const printedBasisNote = !hasRetentions || printedTotal == null ? null
    : rows.find(row => row.key === "total")?.printedCents != null ? "invRecPrintedGross" : "invRecPrintedNet";
  const status = (row: ReconcileRow) => row.diffCents == null ? null : row.diffCents === 0
    ? <span className="text-[#2E7D32]" aria-label={t("invRecMatchesAria")}>{"✓"}</span>
    : <span className="text-terracotta font-medium">{signed(row.computedCents - row.printedCents!)}</span>;

  return (
    <div id={RECONCILE_DETAIL_ID} data-testid="invoice-reconcile-detail" className="space-y-1.5">
      {wide ? (
        // Concepts as columns: Factura / MESAPAY / ✓ or difference.
        <div role="table" aria-labelledby="inv-reconcile-title" className="text-[11px] tabular-nums grid gap-x-3 gap-y-0.5"
          style={{ gridTemplateColumns: `auto repeat(${rows.length}, minmax(0, 1fr))` }}>
          <div role="row" className="contents">
            <span role="columnheader" />
            {rows.map(row => (
              <span key={row.key} role="columnheader" title={t(ROW_LABEL[row.key])}
                className={"text-right text-[10px] leading-tight text-op-muted break-words" + (EMPHASIS.has(row.key) ? " font-medium text-op-text" : "")
                  + (AFTER_TOTAL.has(row.key) ? " border-l border-op-border" : "")}>
                {t(ROW_LABEL[row.key])}
              </span>
            ))}
          </div>
          <div role="row" className="contents">
            <span role="rowheader" className="text-op-muted">{t("invRecInvoice")}</span>
            {rows.map(row => (
              <span key={row.key} role="cell" className={"text-right text-op-muted whitespace-nowrap"
                + (AFTER_TOTAL.has(row.key) ? " border-l border-op-border" : "")}>
                {row.printedCents == null ? t("invRecNotPrinted") : amount(row, row.printedCents)}
              </span>
            ))}
          </div>
          <div role="row" className="contents">
            <span role="rowheader" className="text-op-muted">{t("invRecMesapay")}</span>
            {rows.map(row => (
              <span key={row.key} role="cell" className={"text-right whitespace-nowrap" + (EMPHASIS.has(row.key) ? " font-medium text-xs" : "")
                + (AFTER_TOTAL.has(row.key) ? " border-l border-op-border" : "")}>
                {amount(row, row.computedCents)}{" "}{row.diffCents === 0 && status(row)}
              </span>
            ))}
          </div>
          {rows.some(row => row.diffCents != null && row.diffCents !== 0) && (
            <div role="row" className="contents">
              <span role="rowheader" className="text-op-muted">{t("invRecDifferenceRow")}</span>
              {rows.map(row => (
                <span key={row.key} role="cell" className={"text-right whitespace-nowrap text-[11px]"
                  + (AFTER_TOTAL.has(row.key) ? " border-l border-op-border" : "")}>
                  {row.diffCents != null && row.diffCents !== 0 ? status(row) : null}
                </span>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div role="table" aria-labelledby="inv-reconcile-title" className="text-[11px] tabular-nums">
          <div role="row" className="grid grid-cols-[minmax(0,1fr)_auto_auto] gap-x-3 pb-0.5 text-[10px] text-op-muted">
            <span role="columnheader" />
            <span role="columnheader" className="text-right">{t("invRecInvoice")}</span>
            <span role="columnheader" className="text-right">{t("invRecMesapay")}</span>
          </div>
          {rows.map(row => (
            <div key={row.key} role="row" className={"grid grid-cols-[minmax(0,1fr)_auto_auto] gap-x-3 py-0.5"
              + (EMPHASIS.has(row.key) ? " font-medium text-xs" : "") + (row.key === "payable" ? " border-t border-op-border" : "")}>
              <span role="rowheader" className="break-words">{t(ROW_LABEL[row.key])}</span>
              <span role="cell" className="text-right text-op-muted whitespace-nowrap">
                {row.printedCents == null ? t("invRecNotPrinted") : amount(row, row.printedCents)}
              </span>
              <span role="cell" className="text-right whitespace-nowrap">{amount(row, row.computedCents)} {status(row)}</span>
            </div>
          ))}
        </div>
      )}

      {(adjustmentCents !== 0 || printedTotal == null || printedBasisNote || reasons.length > 0) && (
        <div className="text-[11px] text-op-muted space-y-0.5">
          {adjustmentCents !== 0 && (
            <button type="button" onClick={onClearRounding} className="font-medium hover:text-op-text">
              {t("invRecClearRounding")}
            </button>
          )}
          {printedTotal == null && <p>{t("invRecNoPrintedTotal")}</p>}
          {printedBasisNote && <p>{t(printedBasisNote)}</p>}
          {reasons.length > 0 && (
            <ul className="list-disc pl-4 space-y-0.5 text-op-warn">
              {reasons.map(reason => <li key={reason}>{reason}</li>)}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

/** «Revisé las diferencias: guardarla así», en una línea junto a los botones. */
export function InvoiceReconcileAck({ acked, onAck, warn, inputRef, isNextStep }: {
  acked: boolean;
  onAck: (acked: boolean) => void;
  /** Se intentó confirmar sin marcarla: resaltada. */
  warn: boolean;
  /** Es lo único que falta: destino de «Siguiente pendiente». */
  isNextStep: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
}) {
  const t = useTranslations("opErp");
  return (
    <label data-review-pending={isNextStep ? "ack" : undefined} className={"inline-flex items-center gap-2 rounded-lg border px-2.5 min-h-[36px] text-xs font-medium text-op-text cursor-pointer "
      + (warn && !acked ? "border-terracotta bg-terracotta/10 ring-2 ring-terracotta/40" : "border-op-warn/35 bg-op-warn/10")}>
      <input ref={inputRef} type="checkbox" className="h-4 w-4 shrink-0 accent-ink" checked={acked}
        aria-describedby="inv-reconcile-title" onChange={event => onAck(event.target.checked)} />
      <span>{t("invRecAckShort")}</span>
    </label>
  );
}
