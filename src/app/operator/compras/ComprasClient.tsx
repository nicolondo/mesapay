"use client";

import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { trapTabWithin, useDialogFocus } from "@/components/ui/focusTrap";
import { fixReviewPriceAsTotal, resolveReviewInvoice, reviewLineQtyBase, type InvoiceReviewLine } from "@/lib/erp/invoiceReviewLine";
import { prefillInvoiceDiscounts } from "@/lib/erp/invoiceDiscount";
import { applyInvoiceSupplierMatch, resetInvoiceSupplier } from "@/lib/erp/invoiceReviewAlias";
import { prepareCatalog, type IngredientCandidate } from "@/lib/erp/ingredientCandidates";
import {
  applyAiDecision,
  applyServerSimilar,
  confirmNewBlock,
  inNewBlock,
  undecidedLines,
} from "@/lib/erp/invoiceReviewDecision";
import { NewIngredientsBlock } from "./NewIngredientsBlock";
import type { AiLineDecision } from "@/lib/erp/invoiceCandidateAiShared";
import { initialInvoicePrice, parseInvoiceTaxPct, type InvoiceTaxBasis } from "@/lib/erp/invoiceAmounts";
import { inferPurchaseInvoiceTaxBases } from "@/lib/erp/invoiceTaxBasis";
import { InvoiceTaxColumns, reviewableTaxColumns } from "./InvoiceTaxColumns";
import { InvoiceReconcileAck, InvoiceReconcileDetail, InvoiceReconcileStatus } from "./InvoiceReconcileSummary";
import { InvoiceReviewProgress, type ReviewStage } from "./InvoiceReviewProgress";
import { reviewBlockers, type ReviewBlocker } from "@/lib/erp/invoiceReviewBlockers";
import { invoiceAckKey } from "@/lib/erp/invoiceAckKey";
import { useMediaQuery } from "./oc/useMediaQuery";
import { MODAL_LEVEL, registerModalLayer, subscribeModalLayers, topModalLayer } from "@/components/ui/modalLayers";
import { InvoiceReviewLines, MatchStatusChip } from "./InvoiceReviewLines";
import {
  columnLineAmounts,
  invoiceReconcileRows,
  matchPrintedTotal,
  ROUNDING_MAX_CENTS,
  suggestedRoundingCents,
  taxColumnNeedsReview,
  type TaxCell,
  type TaxCellScope,
  type TaxColumnKey,
  type TaxColumnResolution,
} from "@/lib/erp/invoiceReconcile";
import { DiscountControl } from "./DiscountControl";
import {
  InvoiceRetentionsEditor,
  LineTaxFields,
  useInvoiceRetentions,
  useLineTaxText,
  usePurchaseTaxContext,
  useRetentionRows,
} from "./purchaseTaxUi";
import { DEFAULT_INC_PCT, lineIncCents, lineTaxEditable, receptionLineTax, type LineTaxChoice } from "@/lib/erp/purchaseLineTax";
import { sanitizeDecimalInput } from "@/lib/decimalInput";
import { parseDiscountInput, persistedOrderDiscounts, resolveOrderDiscounts } from "@/lib/erp/purchaseDiscount";
import { retentionTotalCents, type PurchaseRetentionInput } from "@/lib/erp/purchaseRetentions";
import { useLocale, useTranslations } from "next-intl";
import {
  scrollDialogBodyScroll,
  scrollDialogStickyHeaderOp,
  scrollDialogStickyHeaderOpCompact,
  scrollDialogStickyHeaderOpGap2,
} from "@/components/ui/scrollDialogStickyHeader";
import type { Locale } from "@/i18n/config";
import { formatDate, formatMoney, pesosToCents } from "@/lib/format";
import { MoneyInput } from "@/components/MoneyInput";
import { SupplierCombobox } from "@/components/suppliers/SupplierCombobox";
import {
  API_CREATE_ERROR_KEYS,
  Field,
  inputCls,
  splitSupplierText,
  usePurchaseCountry,
  type IngredientRef,
  type SupplierRef,
} from "./shared";
import { NewOrderForm } from "./oc/NewOrderForm";
import { ComprasList, type FilterSupplier } from "./ComprasList";
import { PayStatusChip, StatusChip } from "./chips";
import { confirmErrorMessage } from "./confirmErrorKeys";
import { useListNavigation } from "@/components/billingCustomers/ListControls";
import { DuplicateDocumentAlert, useDuplicateDocumentCheck } from "@/components/suppliers/DuplicateDocumentAlert";
import { parseDuplicateConflict, type DuplicateConflict } from "@/lib/erp/documentNumber";
import type { PoStatus, PurchaseListPage, PurchaseListParams } from "@/lib/erp/purchaseList";
import { detailNavAction, detailPosition } from "@/lib/erp/purchaseListNav";
import { waLink } from "@/lib/crm/phone";
import { applySupplierCredit, SupplierCreditOffer, useSupplierCredit } from "@/components/suppliers/SupplierCreditOffer";
import {
  BASE_UNIT_SYMBOL,
  DISPLAY_UNITS,
  formatBaseQty,
  toBaseQty,
  type MeasureKind,
} from "@/lib/erp/units";
import {
  type InvoiceTaxExtras,
  invoiceGrandTotalCents,
  expectedReceiptCostCents,
  poTotals,
  purchaseLineAmounts,
  purchaseOrderTotals,
  receivedPurchaseLineAmounts,
  purchaseTaxRates,
  retentionsCents,
  totalsMatch,
} from "@/lib/erp/purchaseTax";
import { SupportDocumentPanel } from "@/components/supportDocument/SupportDocumentPanel";

/* ───────────────────────────── Tipos ───────────────────────────────── */

type OrderSummary = Partial<InvoiceTaxExtras> & {
  /** Parte de las retenciones practicada al recibir (no sigue el avance). */
  receptionRetentionCents?: number;
  /** Ajuste al peso de la factura (con signo). */
  roundingCents?: number;
  id: string;
  number: number;
  status: PoStatus;
  createdAt: string | Date;
  // CxP (tab "Por pagar") — el GET de lista devuelve todos los escalares.
  supplierInvoiceNumber: string | null;
  invoiceDueAt: string | Date | null;
  // Abonado acumulado (centavos). Saldo = total bruto recibido − paidCents.
  paidCents: number;
  supplier: { id: string; name: string };
  items: {
    expectedCostCents: number;
    receivedCostCents: number;
    taxPct: number;
    expectedTaxCents: number | null;
    expectedIncCents: number;
    qtyOrderedBase: number;
    receivedQtyBase: number;
  }[];
  _count: { items: number };
};

type OrderDetail = Partial<InvoiceTaxExtras> & {
  receptionRetentionCents?: number;
  roundingCents?: number;
  id: string;
  number: number;
  status: PoStatus;
  notes: string | null;
  expectedAt: string | null;
  sentAt: string | null;
  receivedAt: string | null;
  canceledAt: string | null;
  createdAt: string;
  // CxP (D5)
  supplierInvoiceNumber: string | null;
  invoiceDueAt: string | null;
  paidAt: string | null;
  // Abonado acumulado (centavos). Saldo = total bruto recibido − paidCents.
  paidCents: number;
  supplier: {
    id: string;
    name: string;
    phone: string | null;
    email: string | null;
    paymentTermsDays: number | null;
  };
  createdBy: { id: string; name: string | null } | null;
  items: {
    id: string;
    qtyOrderedBase: number;
    presentations: number | null;
    expectedCostCents: number;
    /** Neto de lista antes de descuentos (#393); null = sin descuento. */
    listCostCents?: number | null;
    receivedQtyBase: number;
    receivedCostCents: number;
    taxPct: number;
    expectedTaxCents: number | null;
    expectedIncCents: number;
    ingredient: { id: string; name: string; measureKind: MeasureKind };
    supplierItem: {
      id: string;
      presentationLabel: string;
      contentQty: number;
    } | null;
  }[];
  // Recepciones del libro (movimientos purchase_in ligados a la OC).
  movements: ReceptionMovement[];
  // Abonos (CxP · F3) — historial de pagos parciales/totales, desc por fecha.
  payments: PurchasePaymentRef[];
  // Facturas subidas (A2.5) — evidencia PDF/foto que originó la OC.
  invoiceUploads: { id: string; fileUrl: string; createdAt: string }[];
};

type ReceptionMovement = {
  id: string;
  qtyBase: number;
  valueCents: number;
  createdAt: string;
  ingredient: { id: string; name: string; measureKind: MeasureKind };
  createdBy: { id: string; name: string | null } | null;
};

/**
 * Abono de una OC (CxP · F3): monto, fecha, cuenta de origen, nota y quién
 * lo registró. `accountCode`/`accountName` son null en los abonos anteriores
 * al campo: para ésos se muestra el texto libre de `method`.
 */
type PurchasePaymentRef = {
  id: string;
  amountCents: number;
  paidAt: string;
  method: string | null;
  accountCode: string | null;
  accountName: string | null;
  note: string | null;
  /** Cruce con una nota crédito del proveedor (no es plata: no se borra acá). */
  supplierCreditNote?: { id: string; number: string } | null;
  createdBy: { id: string; name: string | null } | null;
  createdAt: string;
};

type OrderItem = OrderDetail["items"][number];

/** Cuenta de dinero (caja, banco, pasarela) de donde puede salir un abono. */
type PaymentAccountRef = { code: string; name: string };

/* ─────────────────────────── Helpers ───────────────────────────────── */

/** Consecutivo legible "0007" — el prefijo (OC/PO) vive en i18n. */
function padNumber(n: number): string {
  return String(n).padStart(4, "0");
}

/** "2026-07-10" (input date) → ISO al mediodía local (sin corrimiento de día). */
function dateInputToIso(value: string): string {
  return new Date(`${value}T12:00:00`).toISOString();
}

function isoToDateInput(value: string | null): string {
  if (!value) return "";
  const d = new Date(value);
  const pad = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Hoy como valor de un input date ("2026-07-10"). */
function todayDateInput(): string {
  return isoToDateInput(new Date().toISOString());
}

/** Centavos → texto para un input en pesos (sin separador de miles). */
function centsToPesosInput(cents: number): string {
  return String(Math.round(cents) / 100);
}

/** Texto de un input en pesos → centavos (null si vacío/inválido). */
function pesosInputToCents(value: string): number | null {
  if (value.trim() === "") return null;
  const p = Number(value.replace(",", "."));
  if (!isFinite(p) || p < 0) return null;
  return pesosToCents(p);
}

/** 150000 g → { qty: "150", unit: "kg" } — para precargar inputs de cantidad. */
function baseToInputQty(
  base: number,
  kind: MeasureKind,
): { qty: string; unit: string } {
  const units = DISPLAY_UNITS[kind];
  const big = units[units.length - 1];
  if (big.factor > 1 && base >= big.factor) {
    return { qty: String(base / big.factor), unit: big.symbol };
  }
  // units[0].factor: 1 para g/ml, 1000 para count "un" (base milesimal).
  return { qty: String(base / units[0].factor), unit: units[0].symbol };
}

/** Texto plano → HTML seguro para la vista de impresión. */
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** "2 × Bulto 50 kg — Lomo de res" | "5 kg — Papa" (línea de OC compartida
 *  entre el texto de WhatsApp y la vista imprimible). */
function orderLineText(it: OrderItem, locale: Locale): string {
  const qty =
    it.supplierItem && it.presentations != null
      ? `${it.presentations} × ${it.supplierItem.presentationLabel}`
      : formatBaseQty(it.qtyOrderedBase, it.ingredient.measureKind, locale);
  return `${qty} — ${it.ingredient.name}`;
}

/**
 * Desglose Subtotal + IVA + Total de una lista de líneas netas + taxPct.
 * Si el IVA total es 0 solo muestra el Total (no ensucia con "IVA $0"),
 * salvo `alwaysBreakdown` para contextos donde el desglose siempre ayuda.
 */
function TaxBreakdown({
  lines,
  currency,
  totalLabel,
  alwaysBreakdown,
  discountCents,
  listSubtotalCents,
  incCents = 0,
  retainedCents = 0,
  roundingCents = 0,
  retentionRows,
}: {
  lines: { costCents: number; taxPct: number; taxCents?: number | null }[];
  currency: string;
  totalLabel?: string;
  alwaysBreakdown?: boolean;
  /** Descuento ya aplicado a `lines`; se muestra como fila aparte. */
  discountCents?: number;
  /** Subtotal ANTES del descuento (precio de lista). */
  listSubtotalCents?: number;
  incCents?: number;
  retainedCents?: number;
  /** Retenciones por tipo (si suman `retainedCents`); si no, una sola fila. */
  retentionRows?: { label: string; cents: number }[];
  /** Ajuste al peso de la factura (con signo): su propia fila, ninguna línea. */
  roundingCents?: number;
}) {
  const t = useTranslations("opErp");
  const locale = useLocale() as Locale;
  const { subtotalCents, taxCents, totalCents } = poTotals(lines);
  const rows = retentionRows && retentionRows.reduce((sum, r) => sum + r.cents, 0) === retainedCents
    ? retentionRows
    : [{ label: t("invLineRetentions"), cents: retainedCents }];
  const discount = discountCents ?? 0;
  const showBreakdown = alwaysBreakdown || taxCents > 0 || discount > 0 || incCents > 0 || retainedCents > 0;
  const money = (c: number) => formatMoney(c, { currency, locale, fractionDigits: "auto" });
  return (
    <div className="bg-op-bg/50">
      {showBreakdown && (
        <>
          <div className="flex items-center justify-between px-3 py-1.5">
            <span className="text-[11px] text-op-muted">{t("subtotalLabel")}</span>
            <span className="text-[11px] text-op-muted tabular-nums">
              {money(listSubtotalCents ?? subtotalCents)}
            </span>
          </div>
          {discount > 0 && (
            <div className="flex items-center justify-between px-3 py-1.5">
              <span className="text-[11px] text-op-muted">
                {t("discountLabel")}
              </span>
              <span className="text-[11px] text-ok tabular-nums">
                {`− ${money(discount)}`}
              </span>
            </div>
          )}
          <div className="flex items-center justify-between px-3 py-1.5">
            <span className="text-[11px] text-op-muted">{t("taxLabel")}</span>
            <span className="text-[11px] text-op-muted tabular-nums">
              {money(taxCents)}
            </span>
          </div>
        </>
      )}
      {incCents > 0 && <div className="flex items-center justify-between px-3 py-1.5 text-[11px] text-op-muted">
        <span>{t("invTaxInc")}</span><span>{money(incCents)}</span>
      </div>}
      {retainedCents > 0 && rows.filter((r) => r.cents > 0).map((r) => (
        <div key={r.label} className="flex items-center justify-between px-3 py-1.5 text-[11px] text-op-muted">
          <span>{r.label}</span><span>{`− ${money(r.cents)}`}</span>
        </div>
      ))}
      {roundingCents !== 0 && <div className="flex items-center justify-between px-3 py-1.5 text-[11px] text-op-muted">
        <span>{t("invRecAdjustment")}</span><span>{`${roundingCents > 0 ? "+" : "−"} ${money(Math.abs(roundingCents))}`}</span>
      </div>}
      <div className="flex items-center justify-between px-3 py-2">
        <span className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted">
          {totalLabel ?? t("totalLabel")}
        </span>
        <span className="text-sm font-medium tabular-nums">
          {money(totalCents + incCents - retainedCents + roundingCents)}
        </span>
      </div>
    </div>
  );
}

/* ───────────────────────────── Lista ───────────────────────────────── */

/** Lo que necesitan «Registrar pago» y «Editar factura» de una fila de «Por pagar». */
type PayableRef = Pick<OrderSummary, "id" | "number" | "paidCents" | "supplierInvoiceNumber" | "invoiceDueAt"> & {
  supplier: { id: string; name: string };
  /** Total recibido (la cuenta por pagar). */
  receivedTotalCents: number;
};

export function ComprasClient({
  list,
  params,
  suppliers,
  filterSuppliers,
  currency,
  initialDetailId = null,
}: {
  /** Página de compras con los filtros de la URL (paginada y resumida en el servidor). */
  list: PurchaseListPage;
  params: PurchaseListParams;
  /** Proveedores activos (crear orden, revisar factura). */
  suppliers: SupplierRef[];
  /** Todos los proveedores, también inactivos (filtro de la lista). */
  filterSuppliers: FilterSupplier[];
  currency: string;
  /** `?oc=<id>`: abre el detalle de esa orden (enlace desde los reportes). */
  initialDetailId?: string | null;
}) {
  const t = useTranslations("opErp");
  // Los filtros viven en la URL: cada cambio navega y el servidor vuelve a
  // consultar. Tras crear, recibir o pagar, `refresh` trae la lista al día.
  const nav = useListNavigation();
  const [createOpen, setCreateOpen] = useState(false);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [detailId, setDetailId] = useState<string | null>(initialDetailId);
  const [payFor, setPayFor] = useState<PayableRef | null>(null);
  const [invoiceFor, setInvoiceFor] = useState<PayableRef | null>(null);
  // Carga de factura con IA (A2.5): resultado del POST → sheet de revisión.
  const [invoiceResult, setInvoiceResult] = useState<InvoiceUploadResult | null>(
    null,
  );

  function invalidate() {
    nav.refresh();
  }

  // Posición de la compra abierta en la lista visible (filtros y orden
  // incluidos): alimenta el «3 de 28», las flechas del detalle y los atajos
  // ←/→. Null si la compra no está en la página (p. ej. enlace `?oc=`).
  const detailPos = detailId ? detailPosition(list.rows, detailId, { from: list.from, total: list.total }) : null;

  // Cerrar (✕, Esc o clic afuera) devuelve el foco a la fila de la que se
  // venía — o a la que se llegó con las flechas — para seguir con Tab ahí.
  function closeDetail() {
    const id = detailId;
    setDetailId(null);
    if (id) document.querySelector<HTMLElement>(`[data-po-open="${CSS.escape(id)}"]`)?.focus();
  }

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
        <button
          type="button"
          onClick={() => setCreateOpen(true)}
          className="mp-btn mp-btn--primary mp-btn--block"
        >
          {t("newOrder")}
        </button>
        <button
          type="button"
          onClick={() => setSuggestOpen(true)}
          className="mp-btn mp-btn--secondary mp-btn--block"
        >
          {t("suggestedButton")}
        </button>
        <InvoiceUploadButton onUploaded={setInvoiceResult} />
      </div>

      <ComprasList
        list={list}
        params={params}
        suppliers={filterSuppliers}
        currency={currency}
        nav={nav}
        onOpenDetail={setDetailId}
        onPay={setPayFor}
        onEditInvoice={setInvoiceFor}
      />

      {/* El detalle va ANTES del sheet de creación en el DOM para que el
          sheet (hermano posterior, mismo z) pinte encima si conviven. */}
      {detailId && (
        <OrderDetailSheet
          // Cambiar de compra con las flechas remonta el sheet: estado limpio
          // (edición, abono, recepción) y carga de la orden nueva.
          key={detailId}
          orderId={detailId}
          currency={currency}
          position={detailPos && { pos: detailPos.pos, total: detailPos.total }}
          onPrev={detailPos?.prevId ? () => setDetailId(detailPos.prevId) : null}
          onNext={detailPos?.nextId ? () => setDetailId(detailPos.nextId) : null}
          // Con otro sheet encima (pagar, editar factura, crear…) los atajos
          // del detalle no deben dispararse.
          suspended={Boolean(payFor || invoiceFor || createOpen || suggestOpen || invoiceResult)}
          onClose={closeDetail}
          onChanged={invalidate}
        />
      )}

      {payFor && (
        <RegisterPaymentSheet
          order={payFor}
          currency={currency}
          onClose={() => setPayFor(null)}
          onDone={() => {
            setPayFor(null);
            invalidate();
          }}
        />
      )}

      {invoiceFor && (
        <InvoiceSheet
          order={invoiceFor}
          currency={currency}
          onClose={() => setInvoiceFor(null)}
          onSaved={() => {
            setInvoiceFor(null);
            invalidate();
          }}
        />
      )}

      {createOpen && (
        <NewOrderForm
          suppliers={suppliers}
          currency={currency}
          onClose={() => setCreateOpen(false)}
          onCreated={(id) => {
            setCreateOpen(false);
            invalidate();
            setDetailId(id);
          }}
        />
      )}

      {suggestOpen && (
        <SuggestedSheet
          currency={currency}
          onClose={() => setSuggestOpen(false)}
          onDone={() => {
            setSuggestOpen(false);
            invalidate();
          }}
          onPartial={invalidate}
        />
      )}

      {invoiceResult && (
        <InvoiceReviewSheet
          result={invoiceResult}
          suppliers={suppliers}
          currency={currency}
          onClose={() => setInvoiceResult(null)}
          onConfirmed={(id) => {
            setInvoiceResult(null);
            invalidate();
            setDetailId(id);
          }}
        />
      )}
    </div>
  );
}

/* ─────────────────── OC sugerida por reorden (sheet, D4) ───────────── */

/** Línea sugerida tal cual llega del GET /suggested; `presentations` se
 *  vuelve string editable en el estado local (input controlado). */
type SuggestedLine = {
  ingredientId: string;
  ingredientName: string;
  measureKind: MeasureKind;
  stockQtyBase: number;
  reorderPointBase: number;
  needBase: number;
  supplierItemId: string;
  presentationLabel: string;
  contentQty: number;
  presentations: number;
  lastPriceCents: number | null;
  expectedCostCents: number;
};

type UnassignedLine = {
  ingredientId: string;
  ingredientName: string;
  measureKind: MeasureKind;
  stockQtyBase: number;
  reorderPointBase: number;
  needBase: number;
};

type ReviewLine = Omit<SuggestedLine, "presentations" | "expectedCostCents"> & {
  presentations: string;
};

type ReviewGroup = {
  supplierId: string;
  supplierName: string;
  lines: ReviewLine[];
};

/** Costo esperado de la línea (n × último precio) o null si no hay precio
 *  registrado o el nº de presentaciones digitado no es un entero ≥ 1. */
function reviewLineCost(l: ReviewLine): number | null {
  if (l.lastPriceCents == null) return null;
  const n = Number(l.presentations);
  if (!Number.isInteger(n) || n < 1) return null;
  return n * l.lastPriceCents;
}

function SuggestedSheet({
  currency,
  onClose,
  onDone,
  onPartial,
}: {
  currency: string;
  onClose: () => void;
  /** Todos los borradores se crearon: cerrar + refrescar la lista. */
  onDone: () => void;
  /** Falló un proveedor pero otros ya se crearon: solo refrescar. */
  onPartial: () => void;
}) {
  const t = useTranslations("opErp");
  const locale = useLocale() as Locale;

  // null = cargando; loadErr distingue inventory apagado (403) de red.
  const [groups, setGroups] = useState<ReviewGroup[] | null>(null);
  const [unassigned, setUnassigned] = useState<UnassignedLine[]>([]);
  const [loadErr, setLoadErr] = useState<"load" | "module" | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch("/api/operator/purchase-orders/suggested");
        if (!r.ok) {
          const j = await r.json().catch(() => ({}));
          throw new Error(j.error === "module_disabled" ? "module" : "load");
        }
        const j = await r.json();
        if (cancelled) return;
        setGroups(
          (
            (j.suppliers ?? []) as {
              supplierId: string;
              supplierName: string;
              lines: SuggestedLine[];
            }[]
          ).map((g) => ({
            supplierId: g.supplierId,
            supplierName: g.supplierName,
            lines: g.lines.map((l) => ({
              ...l,
              presentations: String(l.presentations),
            })),
          })),
        );
        setUnassigned((j.unassigned ?? []) as UnassignedLine[]);
      } catch (e) {
        if (!cancelled) {
          setLoadErr((e as Error).message === "module" ? "module" : "load");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  function updatePresentations(
    supplierId: string,
    ingredientId: string,
    value: string,
  ) {
    setGroups((prev) =>
      (prev ?? []).map((g) =>
        g.supplierId === supplierId
          ? {
              ...g,
              lines: g.lines.map((l) =>
                l.ingredientId === ingredientId
                  ? { ...l, presentations: value }
                  : l,
              ),
            }
          : g,
      ),
    );
  }

  /** Quitar la línea; si el proveedor queda vacío, sale del sheet entero. */
  function removeLine(supplierId: string, ingredientId: string) {
    setGroups((prev) =>
      (prev ?? [])
        .map((g) =>
          g.supplierId === supplierId
            ? {
                ...g,
                lines: g.lines.filter((l) => l.ingredientId !== ingredientId),
              }
            : g,
        )
        .filter((g) => g.lines.length > 0),
    );
  }

  async function submit() {
    const gs = groups;
    if (!gs || gs.length === 0 || busy) return;
    setErr(null);
    // Validación completa ANTES de crear nada — o se crean todos o ninguno
    // empieza con líneas inválidas a medias.
    for (const g of gs) {
      for (const l of g.lines) {
        const n = Number(l.presentations);
        if (!Number.isInteger(n) || n < 1) {
          setErr(t("errLineInvalid"));
          return;
        }
      }
    }
    setBusy(true);
    // Un POST por proveedor, secuencial. Si uno falla, los ya creados se
    // quitan de la vista y el sheet queda abierto con los pendientes.
    const remaining = [...gs];
    while (remaining.length > 0) {
      const g = remaining[0];
      const r = await fetch("/api/operator/purchase-orders", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          supplierId: g.supplierId,
          lines: g.lines.map((l) => {
            const n = Number(l.presentations);
            return {
              ingredientId: l.ingredientId,
              supplierItemId: l.supplierItemId,
              presentations: n,
              expectedCostCents: (l.lastPriceCents ?? 0) * n,
              // Acá nadie vio un impuesto: la orden se genera sola desde lo
              // que hace falta reponer. Que lo resuelva el servidor con la
              // regla, en vez de guardar una compra gravada con IVA cero.
              taxDefault: true,
            };
          }),
        }),
      }).catch(() => null);
      if (!r || !r.ok) {
        const j = r ? await r.json().catch(() => ({})) : {};
        const key = API_CREATE_ERROR_KEYS[(j as { error?: string }).error ?? ""];
        setBusy(false);
        setGroups(remaining);
        setErr(
          `${t("suggestedCreateFailed", { name: g.supplierName })} ${
            key ? t(key) : t("errSaveFailed")
          }`,
        );
        if (remaining.length < gs.length) onPartial();
        return;
      }
      remaining.shift();
    }
    setBusy(false);
    onDone();
  }

  const isEmpty =
    groups !== null && groups.length === 0 && unassigned.length === 0;

  return (
    <div
      // Sin cierre al tocar afuera: es un formulario, y un clic perdido borraba lo digitado.
      className="fixed inset-0 z-50 bg-ink/40 flex items-end md:items-center justify-center p-0 md:p-6"
    >
      <div
        className="flex flex-col overflow-hidden w-full md:max-w-xl bg-op-surface rounded-t-3xl md:rounded-3xl border border-op-border max-h-[92dvh]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={scrollDialogStickyHeaderOp}>
          <h2 className="font-display text-2xl">{t("suggestedTitle")}</h2>
          <button
            type="button"
            onClick={onClose}
            className="text-op-muted text-sm shrink-0 min-h-[44px] min-w-[44px] -mt-2 -mr-2"
            aria-label={t("closeSheet")}
          >
            {"✕"}
          </button>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain pt-4 px-5 pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))] md:pb-5">
        <p className="text-[11px] text-op-muted mb-4">{t("suggestedHint")}</p>

        {loadErr === "module" ? (
          <div className="text-xs text-danger">
            {t("suggestedNeedsInventory")}
          </div>
        ) : loadErr === "load" ? (
          <div className="text-xs text-danger">{t("errLoadFailed")}</div>
        ) : groups === null ? (
          <div className="py-6 text-center text-sm text-op-muted">
            {t("loading")}
          </div>
        ) : isEmpty ? (
          <div className="rounded-2xl border border-dashed border-op-border bg-op-bg/50 p-8 text-center text-sm text-op-muted">
            {t("suggestedEmpty")}
          </div>
        ) : (
          <div className="space-y-4">
            {groups.map((g) => {
              const subtotal = g.lines.reduce(
                (sum, l) => sum + (reviewLineCost(l) ?? 0),
                0,
              );
              return (
                <div key={g.supplierId}>
                  <div className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted mb-1">
                    {g.supplierName}
                  </div>
                  <div className="border border-op-border rounded-2xl overflow-hidden">
                    {g.lines.map((l) => {
                      const cost = reviewLineCost(l);
                      return (
                        <div
                          key={l.ingredientId}
                          className="px-3 py-2 border-b border-op-border last:border-b-0"
                        >
                          <div className="flex items-center gap-3">
                            <div className="flex-1 min-w-0">
                              <div className="text-sm font-medium truncate">
                                {l.ingredientName}
                              </div>
                              <div className="text-[11px] text-op-muted mt-0.5 truncate">
                                {[
                                  `${formatBaseQty(
                                    l.stockQtyBase,
                                    l.measureKind,
                                    locale,
                                  )} / ${t("reorderMinRef", {
                                    qty: formatBaseQty(
                                      l.reorderPointBase,
                                      l.measureKind,
                                      locale,
                                    ),
                                  })}`,
                                  l.presentationLabel,
                                ].join(" · ")}
                              </div>
                            </div>
                            <div className="text-sm font-medium tabular-nums shrink-0">
                              {cost == null
                                ? "—"
                                : formatMoney(cost, { currency, locale, fractionDigits: "auto" })}
                            </div>
                          </div>
                          <div className="flex items-center justify-end gap-2 mt-1">
                            <span className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted truncate">
                              {t("fieldPresentationsCount")}
                            </span>
                            <input
                              type="number"
                              min={1}
                              step={1}
                              inputMode="numeric"
                              value={l.presentations}
                              onChange={(e) =>
                                updatePresentations(
                                  g.supplierId,
                                  l.ingredientId,
                                  e.target.value,
                                )
                              }
                              aria-label={t("fieldPresentationsCount")}
                              className="min-h-[40px] w-20 px-2 rounded-lg border border-op-border bg-op-bg text-sm text-center shrink-0"
                            />
                            <button
                              type="button"
                              onClick={() =>
                                removeLine(g.supplierId, l.ingredientId)
                              }
                              className="min-h-[40px] px-2 rounded-full text-[11px] font-medium text-danger hover:bg-danger/10 shrink-0"
                            >
                              {t("removeLine")}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                    <div className="flex items-center justify-between px-3 py-2 bg-op-bg/50">
                      <span className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted">
                        {t("orderTotalLabel")}
                      </span>
                      <span className="text-sm font-medium tabular-nums">
                        {formatMoney(subtotal, { currency, locale, fractionDigits: "auto" })}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}

            {/* Bajo mínimo pero sin proveedor preferido — informativo. */}
            {unassigned.length > 0 && (
              <div>
                <div className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted mb-1">
                  {t("suggestedUnassignedTitle")}
                </div>
                <div className="border border-op-border rounded-2xl overflow-hidden">
                  {unassigned.map((u) => (
                    <div
                      key={u.ingredientId}
                      className="flex items-center gap-3 px-3 py-2 border-b border-op-border last:border-b-0"
                    >
                      <div className="flex-1 min-w-0">
                        <div className="text-sm font-medium truncate">
                          {u.ingredientName}
                        </div>
                        <div className="text-[11px] text-op-muted mt-0.5 truncate">
                          {`${formatBaseQty(
                            u.stockQtyBase,
                            u.measureKind,
                            locale,
                          )} / ${t("reorderMinRef", {
                            qty: formatBaseQty(
                              u.reorderPointBase,
                              u.measureKind,
                              locale,
                            ),
                          })}`}
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <div className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted">
                          {t("suggestedNeedLabel")}
                        </div>
                        <div className="text-sm font-medium tabular-nums">
                          {formatBaseQty(u.needBase, u.measureKind, locale)}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
                <div className="text-[10px] text-op-muted mt-1">
                  {t("suggestedUnassignedHint")}
                </div>
              </div>
            )}
          </div>
        )}

        {err && <div className="text-xs text-danger mt-3">{err}</div>}

        <div className="flex items-center justify-end gap-3 mt-4">
          <button
            type="button"
            onClick={onClose}
            className="mp-btn mp-btn--secondary"
          >
            {t("cancel")}
          </button>
          {groups !== null && groups.length > 0 && (
            <button
              type="button"
              onClick={submit}
              disabled={busy}
              className="mp-btn mp-btn--primary"
            >
              {busy
                ? t("creating")
                : t("suggestedCreate", { count: groups.length })}
            </button>
          )}
        </div>
        </div>
      </div>
    </div>
  );
}

/* ──────────────── Cargar factura con IA (A2.5) — tipos ─────────────── */

/** Línea cruda de la extracción de la IA. */
type ExtractionLine = {
  description: string;
  quantity: number;
  unit: string | null;
  unitPriceCents: number | null;
  lineTotalCents: number | null;
  unitPriceTaxBasis?: InvoiceTaxBasis;
  lineTotalTaxBasis?: InvoiceTaxBasis;
  unitPriceTaxBasisConflict?: boolean;
  lineTotalTaxBasisConflict?: boolean;
  unitPriceLabel?: string | null;
  lineTotalLabel?: string | null;
  lineTaxCents?: number | null;
  lineIncCents?: number | null;
  lineIncAmbiguous?: boolean;
  // Celdas de impuesto tal cual impresas (ausentes en lecturas viejas).
  lineTaxCell?: TaxCell | null;
  lineIncCell?: TaxCell | null;
  arithmeticDiffCents?: number | null;
  // Descuento impreso en la línea (ausente en lecturas viejas).
  listUnitPriceCents?: number | null;
  lineDiscountPct?: number | null;
  lineDiscountCents?: number | null;
  taxPct: string | null;
  confidence: number;
};

type SupplierMatch =
  | { kind: "matched"; supplier: { id: string; name: string; nit: string | null } }
  | { kind: "suggest_create"; name: string; nit: string | null };

type IngredientMatch =
  | {
      kind: "matched";
      ingredient: { id: string; name: string; measureKind: MeasureKind };
    }
  | { kind: "suggest_create"; name: string };

type SuggestedPresentation = {
  supplierItemId: string;
  presentationLabel: string;
  contentQty: number;
  lastPriceCents: number | null;
};

type MatchLine = {
  sourceLineIndex?: number;
  matchSource?: "alias" | "name";
  aliasUnavailable?: boolean;
  /** Ausentes en respuestas de una versión anterior del servidor. */
  decision?: "auto" | "decide" | "new";
  candidates?: IngredientCandidate[];
  cleanName?: string;
  line: ExtractionLine;
  lowConfidence: boolean;
  ingredient: IngredientMatch;
  suggestedPresentation: SuggestedPresentation | null;
};

/** Respuesta del POST /api/operator/purchase-invoices. */
type InvoiceUploadResult = {
  uploadId: string;
  fileUrl: string;
  extraction: {
    documentType: "factura" | "cuenta_de_cobro" | "otro" | null;
    supplierNit: string | null;
    supplierName: string | null;
    supplierInvoiceNumber: string | null;
    issueDate: string | null;
    currency: "COP" | "MXN" | "unknown";
    lines: ExtractionLine[];
    // Totales IMPRESOS que leyó la IA (para validar concordancia); null si
    // no se ven en el documento.
    invoiceSubtotalCents: number | null;
    invoiceDiscountCents?: number | null;
    invoiceTaxCents: number | null;
    // Total impreso: el de la factura (antes de retenciones) o el neto.
    invoiceTotalCents: number | null;
    // «Neto a pagar» impreso aparte del total (lecturas nuevas).
    invoiceNetPayableCents?: number | null;
    // Otros impuestos discriminados a nivel documento (ERP A3).
    invoiceIncCents: number | null;
    retefuenteCents: number | null;
    reteIvaCents: number | null;
    reteIcaCents: number | null;
    // «Ajustes» del pie, con signo; cómo se leyó cada columna de impuesto.
    invoiceAdjustmentCents?: number | null;
    columnHeaders?: string[];
    taxColumns?: { iva: TaxColumnResolution | null; consumo: TaxColumnResolution | null };
    confidence: number;
    notes?: string;
  };
  match: {
    supplier: SupplierMatch;
    lines: MatchLine[];
    computedTotalCents: number;
  };
};

// Errores del POST de subida → clave i18n (fallback invUploadErrFailed).
const API_UPLOAD_ERROR_KEYS: Record<string, string> = {
  no_file: "invUploadErrNoFile",
  bad_format: "invUploadErrBadFormat",
  bad_size: "invUploadErrBadSize",
  module_disabled: "invUploadErrModuleDisabled",
  ai_response_incomplete: "invUploadErrIncomplete",
  ai_invalid_response: "invUploadErrInvalidResponse",
  ai_timeout: "invUploadErrTimeout",
  no_lines: "invUploadErrNoLines",
  not_a_document: "invUploadErrNotDocument",
};

// Errores del POST de confirmación → clave i18n: ver confirmErrorKeys.ts.
// Un código sin mapear se muestra tal cual junto al genérico: un error mudo
// escondió en producción por qué una factura entera no se podía guardar.

/* ──────────── Cargar factura: botón + spinner de lectura IA ────────── */

function InvoiceUploadButton({
  onUploaded,
}: {
  onUploaded: (result: InvoiceUploadResult) => void;
}) {
  const t = useTranslations("opErp");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // La IA reconoció una NOTA CRÉDITO: se registra en Compras › Notas crédito.
  const [creditNoteUploadId, setCreditNoteUploadId] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const requestInFlight = useRef(false);
  const inputId = "inv-upload-file";
  const errorId = "inv-upload-error";

  async function handleFile(file: File) {
    // The ref also covers a second click before React renders disabled controls.
    if (requestInFlight.current) return;
    requestInFlight.current = true;
    setSelectedFile(file);
    setErr(null);
    setCreditNoteUploadId(null);
    setBusy(true);
    try {
      const body = new FormData();
      body.append("file", file);
      const r = await fetch("/api/operator/purchase-invoices", {
        method: "POST",
        body,
      });
      const j = await r.json().catch(() => null) as (InvoiceUploadResult & { error?: unknown }) | null;
      if (j?.error === "credit_note_detected" && typeof (j as { uploadId?: unknown }).uploadId === "string") {
        setSelectedFile(null);
        setCreditNoteUploadId((j as { uploadId: string }).uploadId);
        return;
      }
      if (!r.ok || j?.error) {
        const key = typeof j?.error === "string" ? API_UPLOAD_ERROR_KEYS[j.error] : undefined;
        setErr(key ? t(key) : t("invUploadErrFailed"));
        return;
      }
      // A failed/legacy extraction must never look like an invoice worth $0.
      if (!j || typeof j.uploadId !== "string" || typeof j.fileUrl !== "string"
        || !Array.isArray(j.extraction?.lines) || !Array.isArray(j.match?.lines)
        || !j.match.supplier) {
        setErr(t("invUploadErrInvalidResponse"));
        return;
      }
      if (j.extraction.lines.length === 0 || j.match.lines.length === 0) {
        setErr(t("invUploadErrNoLines"));
        return;
      }
      setSelectedFile(null);
      onUploaded(j);
    } catch {
      setErr(t("invUploadErrFailed"));
    } finally {
      requestInFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <>
      {/* La carga ocupa las 2 columnas del grid (fila propia). */}
      <button
        type="button"
        data-invoice-upload=""
        disabled={busy}
        onClick={() => inputRef.current?.click()}
        aria-describedby={err ? errorId : undefined}
        className="col-span-2 min-h-[44px] px-2 rounded-full border border-op-border bg-op-surface text-sm font-medium hover:bg-op-bg flex items-center justify-center disabled:opacity-50 disabled:cursor-wait"
      >
        {t(err ? "invUploadChooseAnother" : "invUploadButton")}
      </button>
      <input
        ref={inputRef}
        id={inputId}
        type="file"
        accept=".pdf,image/*"
        disabled={busy}
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          // Reset para permitir re-subir el mismo archivo tras un error.
          e.target.value = "";
          if (file) void handleFile(file);
        }}
      />
      {creditNoteUploadId && (
        <div role="status" className="col-span-2 lg:col-span-4 rounded-2xl border border-op-border bg-op-surface p-4">
          <p className="text-sm font-medium">{t("invUploadCreditNoteTitle")}</p>
          <p className="mt-1 text-xs text-op-muted">{t("invUploadCreditNoteBody")}</p>
          <a
            href={`/operator/compras/notas-credito?desdeFactura=${encodeURIComponent(creditNoteUploadId)}`}
            className="mp-btn mp-btn--primary mp-btn--sm mt-3"
          >
            {t("invUploadCreditNoteOpen")}
          </a>
        </div>
      )}
      {err && (
        <div className="col-span-2 rounded-2xl border border-danger/20 bg-danger/5 p-4">
          <p id={errorId} role="alert" className="text-sm leading-relaxed text-danger">{err}</p>
          {selectedFile && <>
            <p className="mt-2 break-all text-xs text-op-muted">{t("invUploadSelectedFile", { name: selectedFile.name })}</p>
            <button type="button" disabled={busy} onClick={() => void handleFile(selectedFile)}
              className="mt-3 min-h-[44px] rounded-full border border-op-border bg-op-surface px-4 text-sm font-medium hover:bg-op-bg disabled:opacity-50">
              {t("invUploadRetry")}
            </button>
          </>}
        </div>
      )}

      {busy && (
        <div className="fixed inset-0 z-50 bg-ink/40 flex items-center justify-center p-6">
          <div className="bg-op-surface rounded-3xl border border-op-border p-8 max-w-xs w-full text-center">
            <div className="mx-auto mb-4 h-8 w-8 rounded-full border-2 border-op-border border-t-ink animate-spin" />
            <div role="status" className="text-sm font-medium">{t("invUploadReading")}</div>
            <p className="text-[11px] text-op-muted mt-1">
              {t("invUploadReadingHint")}
            </p>
          </div>
        </div>
      )}
    </>
  );
}

/* ───────────────── Revisar factura (sheet, D4/D5) ──────────────────── */

/** Estado editable de una línea de la revisión. */
let invLineKeySeq = 0;

/** Raw major units for MoneyInput, preserving cents. */
function centsToPesosDigits(c: number | null | undefined): string {
  return c && c > 0 ? String(c / 100) : "";
}

/** Dígitos crudos de pesos (MoneyInput) → centavos. */
function pesosDigitsToCents(digits: string): number {
  const p = Number(digits);
  return digits && isFinite(p) && p > 0 ? pesosToCents(p) : 0;
}

/** Construye una línea de revisión desde un MatchLine de la IA. */
/** Infiere la medida de un insumo NUEVO desde la unidad leída (texto libre). */
function inferMeasureFromUnit(unit: string | null): MeasureKind | null {
  if (!unit) return null;
  const u = unit.toLowerCase();
  if (/(^|\W)(kg|kilo|kilos|kgr|g|gr|grs|gramo|gramos|lb|libra|libras|arroba|@)(\W|$)/.test(u))
    return "mass";
  if (/(^|\W)(l|lt|lts|litro|litros|ml|cc|gal|galon|garrafa)(\W|$)/.test(u))
    return "volume";
  if (/(^|\W)(un|und|unid|unidad|unidades|u|caja|cajas|bulto|paq|paquete|pack|docena|lata|latas|botella|botellas|bolsa|bolsas)(\W|$)/.test(u))
    return "count";
  return null;
}
/** Unidad de display por defecto (grande, para admitir cantidades decimales). */
function defaultUnitFor(kind: MeasureKind): string {
  return kind === "mass" ? "kg" : kind === "volume" ? "L" : "un";
}
/** Si la unidad leída coincide con un símbolo de display de esa medida, úsalo. */
function matchReadUnit(kind: MeasureKind, unit: string | null): string | null {
  if (!unit) return null;
  const u = unit.trim().toLowerCase();
  return DISPLAY_UNITS[kind].find((d) => d.symbol.toLowerCase() === u)?.symbol ?? null;
}

/**
 * Consumo del pie que no está en ninguna línea (facturas que solo lo imprimen
 * abajo). Si las líneas traen su columna de consumo, todo el consumo está en
 * ellas: una diferencia con el pie es una diferencia, no un saldo por repartir.
 */
function unallocatedFooterConsumption(extraction: InvoiceUploadResult["extraction"]): number {
  if (extraction.lines.some((l) => l.lineIncCell != null)) return 0;
  return Math.max(0, (extraction.invoiceIncCents ?? 0)
    - extraction.lines.reduce((sum, l) => sum + (l.lineIncCents ?? 0), 0));
}

function matchLineToReviewLine(m: MatchLine, index: number): InvoiceReviewLine {
  const ing = m.ingredient;
  const q = m.line.quantity;
  // Insumo nuevo: inferir la medida de la unidad leída; si no se puede,
  // una cantidad DECIMAL casi siempre es peso/volumen (conteo es entero),
  // así que default masa; una entera, conteo.
  const measureKind: MeasureKind =
    ing.kind === "matched"
      ? ing.ingredient.measureKind
      : (inferMeasureFromUnit(m.line.unit) ??
        (Number.isInteger(q) ? "count" : "mass"));
  return {
    key: ++invLineKeySeq,
    sourceLineIndex: m.sourceLineIndex ?? index,
    sourceDescription: m.line.description,
    rememberMatch: false,
    matchSource: m.matchSource,
    aliasUnavailable: m.aliasUnavailable,
    candidates: m.candidates ?? [],
    pendingDecision: m.decision === "decide",
    ingredientId: ing.kind === "matched" ? ing.ingredient.id : null,
    ingredientName:
      ing.kind === "matched" ? ing.ingredient.name : ing.name,
    measureKind,
    suggestedPresentation: m.suggestedPresentation,
    qtyMode: m.suggestedPresentation ? "presentation" : "direct",
    // Presentación: si la cantidad leída es un entero, suele ser el # de
    // presentaciones (2 cajas). Si no, arranca en 1 y el operador ajusta.
    presentations:
      m.suggestedPresentation && Number.isInteger(q) && q > 0
        ? String(q)
        : "1",
    // PRELLENAR la cantidad leída (antes quedaba vacía — había que
    // re-teclearla).
    qty: q > 0 ? String(q) : "",
    unit: matchReadUnit(measureKind, m.line.unit) ?? defaultUnitFor(measureKind),
    ...initialInvoicePrice(m.line),
    taxPct: parseInvoiceTaxPct(m.line.taxPct),
    lowConfidence: m.lowConfidence,
    readUnit: m.line.unit,
    readQty: m.line.quantity,
    arithmeticDiffCents: m.line.arithmeticDiffCents ?? null,
    incCellCents: m.line.lineIncCell?.cents ?? null,
  };
}

const INV_MODE_STORAGE_KEY = "mesapay:invReviewMode";
/** Factura al lado de las líneas en escritorio: abierta salvo que se oculte. */
const INV_EVIDENCE_STORAGE_KEY = "mesapay:invReviewEvidence";

function InvoiceReviewSheet({
  result,
  suppliers,
  currency,
  onClose,
  onConfirmed,
}: {
  result: InvoiceUploadResult;
  suppliers: SupplierRef[];
  currency: string;
  onClose: () => void;
  onConfirmed: (orderId: string) => void;
}) {
  const t = useTranslations("opErp");
  const locale = useLocale() as Locale;
  const country = usePurchaseCountry();
  const taxRates = useMemo(() => purchaseTaxRates(country), [country]);

  const { uploadId, fileUrl, extraction, match } = result;
  const isPdf = /\.pdf(\?|$)/i.test(fileUrl);
  /** En móvil: contraer la evidencia para llegar antes a los campos. */
  const [previewCompact, setPreviewCompact] = useState(false);
  // Desde lg la factura va en una columna fija al lado de las líneas (sin
  // scroll propio) y se puede ocultar para dar todo el ancho a las líneas.
  const sidePane = useMediaQuery("(min-width: 1024px)");
  const [evidenceOpen, setEvidenceOpen] = useState(() => {
    try {
      return window.localStorage.getItem(INV_EVIDENCE_STORAGE_KEY) !== "hidden";
    } catch {
      return true;
    }
  });
  function toggleEvidence() {
    const next = !evidenceOpen;
    setEvidenceOpen(next);
    try {
      window.localStorage.setItem(INV_EVIDENCE_STORAGE_KEY, next ? "shown" : "hidden");
    } catch {
      // Sin persistencia; no es bloqueante.
    }
  }
  // Desde md la evidencia queda fija arriba del cuerpo: su alto (más el
  // enlace «Ver PDF») cabe entre la cabecera y el pie fijo de totales, si no
  // el final del recorrido le cortaba la parte de arriba.
  const previewMediaClass = previewCompact
    ? "w-full h-36 md:h-[calc(92dvh-18.5rem)]"
    : "w-full h-[65dvh] md:h-[calc(92dvh-18.5rem)]";

  // Proveedor: emparejado o crear nuevo (toggle entre existente/nuevo).
  const [supplier, setSupplier] = useState<SupplierRef | null>(
    match.supplier.kind === "matched"
      ? {
          id: match.supplier.supplier.id,
          name: match.supplier.supplier.name,
        }
      : null,
  );
  const [creatingSupplier, setCreatingSupplier] = useState(
    match.supplier.kind === "suggest_create",
  );
  const [newSupplierName, setNewSupplierName] = useState(
    match.supplier.kind === "suggest_create" ? match.supplier.name : "",
  );
  const [newSupplierNit, setNewSupplierNit] = useState(
    match.supplier.kind === "suggest_create"
      ? (match.supplier.nit ?? "")
      : (extraction.supplierNit ?? ""),
  );
  const [supplierMatchBusy, setSupplierMatchBusy] = useState(false);
  const [supplierMatchError, setSupplierMatchError] = useState(false);
  const supplierMatchRequest = useRef(0);

  const [invoiceNumber, setInvoiceNumber] = useState(
    extraction.supplierInvoiceNumber ?? "",
  );
  const [issueDate, setIssueDate] = useState(
    extraction.issueDate ?? "",
  );

  // Descuentos del proveedor (prellenado determinista, una sola vez).
  const [discountPrefill] = useState(() => {
    // Also interpret older pending uploads, once. Later supplier/ingredient
    // matches must never overwrite an operator's tax choice.
    const inferred = inferPurchaseInvoiceTaxBases(extraction);
    const built = match.lines.map((line, index) => matchLineToReviewLine({ ...line,
      line: inferred.lines[line.sourceLineIndex ?? index] ?? line.line,
    }, index));
    // Only what the printed numbers prove is prefilled; a net price that
    // already contains the discount is never discounted again.
    return prefillInvoiceDiscounts(inferred, built, {
      incCents: unallocatedFooterConsumption(extraction),
      retentionsCents: (extraction.retefuenteCents ?? 0) + (extraction.reteIvaCents ?? 0) + (extraction.reteIcaCents ?? 0),
    });
  });
  const [lines, setLines] = useState<InvoiceReviewLine[]>(discountPrefill.lines);
  const [orderDiscRaw, setOrderDiscRaw] = useState(discountPrefill.orderDiscRaw);
  const [orderDiscIsPct, setOrderDiscIsPct] = useState(discountPrefill.orderDiscIsPct);
  const [orderDiscFromInvoice, setOrderDiscFromInvoice] = useState(discountPrefill.orderDiscountFromInvoice);

  // Insumos existentes para el picker "usar existente" (carga diferida).
  const [ingredients, setIngredients] = useState<IngredientRef[] | null>(null);
  // Todo el catálogo (también archivados): el aviso de parecidos al crear.
  const [allIngredients, setAllIngredients] = useState<IngredientRef[] | null>(null);
  const catalog = useMemo(() => allIngredients
    ? prepareCatalog(allIngredients.map((i) => ({ id: i.id, name: i.name, measureKind: i.measureKind, active: i.active })))
    : null, [allIngredients]);
  const [ingredientsError, setIngredientsError] = useState(false);
  const [ingredientsAttempt, setIngredientsAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch("/api/operator/ingredients");
        if (!r.ok) throw new Error("ingredients_unavailable");
        const j = await r.json();
        if (cancelled) return;
        const all = (j.ingredients ?? []) as IngredientRef[];
        setAllIngredients(all);
        setIngredients(all.filter((i) => i.active));
      } catch {
        if (!cancelled) setIngredientsError(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [ingredientsAttempt]);

  /** «Restaurar y usar» un insumo archivado propuesto como parecido. */
  async function restoreIngredient(candidate: IngredientCandidate): Promise<boolean> {
    try {
      const r = await fetch(`/api/operator/ingredients/${encodeURIComponent(candidate.id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ active: true }),
      });
      if (!r.ok) return false;
      const restored = { id: candidate.id, name: candidate.name, measureKind: candidate.measureKind, active: true };
      setAllIngredients((all) => all?.map((i) => (i.id === candidate.id ? { ...i, active: true } : i)) ?? all);
      setIngredients((list) => list && !list.some((i) => i.id === candidate.id) ? [...list, restored] : list);
      return true;
    } catch {
      return false;
    }
  }

  // Recomendación de la IA para las líneas por decidir (una llamada por
  // factura y proveedor). Si falla o tarda, la revisión sigue igual.
  const [aiBusy, setAiBusy] = useState(false);
  const aiAsked = useRef<string | null>(null);
  const linesRef = useRef<InvoiceReviewLine[]>([]);
  const askAi = useEffectEvent(async (supplierId: string | null) => {
    const indexes = linesRef.current
      .filter((l) => (l.pendingDecision || (inNewBlock(l) && (l.candidates?.length ?? 0) > 0))
        && !l.manuallySelected && l.sourceLineIndex != null)
      .map((l) => l.sourceLineIndex!);
    const key = `${supplierId ?? ""}|${indexes.join(",")}`;
    if (indexes.length === 0 || aiAsked.current === key) return;
    aiAsked.current = key;
    setAiBusy(true);
    try {
      const r = await fetch(`/api/operator/purchase-invoices/${uploadId}/candidates-ai`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ supplierId, sourceLineIndexes: indexes, locale }),
      });
      if (!r.ok || aiAsked.current !== key) return;
      const data = await r.json() as { decisions?: AiLineDecision[] };
      const decisions = new Map((data.decisions ?? []).map((d) => [d.sourceLineIndex, d]));
      setLines((previous) => previous.map((line) => {
        const decision = line.sourceLineIndex == null ? undefined : decisions.get(line.sourceLineIndex);
        return decision ? applyAiDecision(line, decision) : line;
      }));
    } catch {
      // Sin recomendación: se decide a mano, como siempre.
    } finally {
      if (aiAsked.current === key) setAiBusy(false);
    }
  });

  useEffect(() => {
    linesRef.current = lines;
  });
  useEffect(() => {
    if (supplierMatchBusy || supplierMatchError) return;
    void askAi(supplier?.id ?? null);
  }, [supplier?.id, supplierMatchBusy, supplierMatchError]);

  function retryIngredients() {
    setIngredientsError(false);
    setIngredientsAttempt(attempt => attempt + 1);
  }

  async function changeReviewSupplier(next: SupplierRef | null, preserveSelection = false) {
    const requestId = ++supplierMatchRequest.current;
    setSupplier(next);
    setSupplierMatchError(false);
    if (!preserveSelection) setLines(previous => previous.map(resetInvoiceSupplier));
    setSupplierMatchBusy(next != null);
    if (!next) return;
    try {
      const response = await fetch(`/api/operator/purchase-invoices/${uploadId}?supplierId=${encodeURIComponent(next.id)}`);
      if (!response.ok) throw new Error("supplier_match_unavailable");
      const data = await response.json() as { match: InvoiceUploadResult["match"] | null };
      if (!data.match) throw new Error("supplier_match_unavailable");
      if (requestId !== supplierMatchRequest.current) return;
      const matches = new Map(data.match.lines.map((line, index) => [line.sourceLineIndex ?? index, line]));
      setLines(previous => previous.map(line => {
        const match = line.sourceLineIndex == null ? undefined : matches.get(line.sourceLineIndex);
        return match ? applyInvoiceSupplierMatch(line, match) : line;
      }));
    } catch {
      if (requestId === supplierMatchRequest.current) setSupplierMatchError(true);
    } finally {
      if (requestId === supplierMatchRequest.current) setSupplierMatchBusy(false);
    }
  }

  // Modo de confirmación (D5): recordado por comercio en localStorage. El
  // sheet solo se monta en el cliente tras subir, así que leer en el lazy
  // init no arriesga hydration mismatch.
  const [mode, setMode] = useState<"draft" | "receive">(() => {
    try {
      const saved = window.localStorage.getItem(INV_MODE_STORAGE_KEY);
      return saved === "receive" ? "receive" : "draft";
    } catch {
      return "draft";
    }
  });
  const [dueDate, setDueDate] = useState("");
  function changeMode(m: "draft" | "receive") {
    setMode(m);
    try {
      window.localStorage.setItem(INV_MODE_STORAGE_KEY, m);
    } catch {
      // Sin persistencia; no es bloqueante.
    }
  }

  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [err, setErr] = useState<string | null>(null);
  // Factura ya registrada: aviso temprano mientras se revisa (proveedor +
  // número) y el 409 del servidor al confirmar. Sin número, el servidor
  // advierte si hay otra igual del día y «Guardar de todas formas» reenvía.
  const [conflict, setConflict] = useState<DuplicateConflict | null>(null);
  const allowPossibleDuplicate = useRef(false);
  const earlyDuplicate = useDuplicateDocumentCheck({
    supplierId: supplier?.id ?? null,
    taxId: supplier ? null : newSupplierNit,
    number: invoiceNumber,
  });
  const duplicate = conflict ?? (earlyDuplicate ? { code: "early" as const, existing: earlyDuplicate } : null);

  // The supplier the invoice matched stays selectable even if it is not in
  // the active list loaded with the page.
  const supplierOptions = useMemo(
    () => (supplier && !suppliers.some((s) => s.id === supplier.id) ? [...suppliers, supplier] : suppliers),
    [suppliers, supplier],
  );

  // Preview and confirmation share one interpretation, including exact VAT
  // and both discount levels (the same proration the server re-checks).
  const resolved = useMemo(
    () => resolveReviewInvoice(lines, parseDiscountInput(orderDiscRaw, orderDiscIsPct)),
    [lines, orderDiscRaw, orderDiscIsPct],
  );
  const totals = useMemo(
    () => ({ subtotalCents: resolved.netCents, taxCents: resolved.taxCents }),
    [resolved],
  );

  // Otros impuestos del documento (ERP A3): INC (impoconsumo) + retenciones,
  // que la IA leyó y el operador verifica. En pesos enteros (MoneyInput).
  const [incPesos, setIncPesos] = useState(() =>
    centsToPesosDigits(unallocatedFooterConsumption(extraction)),
  );
  const [retefuentePesos, setRetefuentePesos] = useState(() =>
    centsToPesosDigits(extraction.retefuenteCents),
  );
  const [reteIvaPesos, setReteIvaPesos] = useState(() =>
    centsToPesosDigits(extraction.reteIvaCents),
  );
  const [reteIcaPesos, setReteIcaPesos] = useState(() =>
    centsToPesosDigits(extraction.reteIcaCents),
  );
  const extras = useMemo<InvoiceTaxExtras>(
    () => ({
      incCents: pesosDigitsToCents(incPesos) + lines.reduce((sum, l) => sum + pesosDigitsToCents(l.incAmount), 0),
      retefuenteCents: pesosDigitsToCents(retefuentePesos),
      reteIvaCents: pesosDigitsToCents(reteIvaPesos),
      reteIcaCents: pesosDigitsToCents(reteIcaPesos),
    }),
    [incPesos, retefuentePesos, reteIvaPesos, reteIcaPesos, lines],
  );
  const unallocatedConsumption = pesosDigitsToCents(incPesos) > 0;
  const incompleteAmounts = !resolved.complete;
  // Total a pagar = subtotal + IVA + INC − retenciones.
  const grandTotalCents = useMemo(
    () => invoiceGrandTotalCents(totals.subtotalCents, totals.taxCents, extras),
    [totals.subtotalCents, totals.taxCents, extras],
  );
  // «Ajustes» / ajuste al peso impreso: una fila aparte del total a pagar,
  // nunca repartida entre las líneas. Solo si es un redondeo.
  const [adjustmentCents, setAdjustmentCents] = useState(() => {
    const printed = extraction.invoiceAdjustmentCents;
    return printed != null && Number.isSafeInteger(printed) && Math.abs(printed) <= ROUNDING_MAX_CENTS ? printed : 0;
  });
  // Neto a pagar al proveedor (lo que queda en la cuenta por pagar) y el
  // total de la factura antes de retenciones: las retenciones las practica
  // el comercio y se restan UNA sola vez, del total de la factura.
  const payableCents = grandTotalCents + adjustmentCents;
  const retainedCents = retentionsCents(extras);
  const invoiceTotalCents = payableCents + retainedCents;
  // Concordancia con el total IMPRESO de la factura (si se leyó), que puede
  // ser el total de la factura o el neto ya sin retenciones.
  const mismatch = useMemo(() => {
    const printed = extraction.invoiceTotalCents;
    return printed != null
      && !totalsMatch(matchPrintedTotal(printed, invoiceTotalCents, retainedCents).computedCents, printed);
  }, [invoiceTotalCents, retainedCents, extraction.invoiceTotalCents]);

  // Columnas de impuesto (por unidad / total de la línea / %): la lectura
  // que dejó la conciliación y si el operador la cambió a mano. Cambiarla
  // recalcula todas las líneas con la misma cuenta del servidor.
  const reviewColumns = useMemo(() => reviewableTaxColumns(extraction.taxColumns), [extraction.taxColumns]);
  const [columnScopes, setColumnScopes] = useState<Record<TaxColumnKey, TaxCellScope | null>>(() => ({
    iva: extraction.taxColumns?.iva?.scope ?? null,
    consumo: extraction.taxColumns?.consumo?.scope ?? null,
  }));
  const [manualColumns, setManualColumns] = useState<Record<TaxColumnKey, boolean>>({ iva: false, consumo: false });
  // Encabezado impreso y lectura aplicada de cada columna, para la tabla.
  const reviewLineColumns = useMemo(() => ({
    iva: extraction.taxColumns?.iva ? { header: extraction.taxColumns.iva.header, scope: columnScopes.iva } : null,
    consumo: extraction.taxColumns?.consumo ? { header: extraction.taxColumns.consumo.header, scope: columnScopes.consumo } : null,
  }), [extraction.taxColumns, columnScopes]);

  function changeColumnScope(key: TaxColumnKey, scope: TaxCellScope) {
    const amounts = columnLineAmounts(extraction, key, scope);
    // Re-detect whether each amount includes taxes, with the new consumption/IVA.
    const reread = inferPurchaseInvoiceTaxBases({ ...extraction, lines: extraction.lines.map((line, index) => key === "consumo"
      ? { ...line, lineIncCents: line.lineIncCell == null ? line.lineIncCents ?? null : amounts[index] ?? null,
        lineIncAmbiguous: line.lineIncCell != null && amounts[index] == null }
      : { ...line, lineTaxCents: line.lineTaxCell == null ? line.lineTaxCents ?? null : amounts[index] ?? null }) });
    const nextLines = lines.map((line) => {
      const index = line.sourceLineIndex;
      const source = index == null ? undefined : extraction.lines[index];
      if (index == null || !source) return line;
      const amount = amounts[index];
      const pesos = amount == null ? "" : String(amount / 100);
      const changes: Partial<InvoiceReviewLine> = key === "consumo"
        ? source.lineIncCell == null ? {} : { incAmount: pesos, incNeedsReview: amount == null }
        : source.lineTaxCell == null ? {} : { taxAmount: pesos };
      const initial = reread.lines[index] ? initialInvoicePrice(reread.lines[index]!) : null;
      const basis = initial && !line.taxBasisManual && initial.amountKind === line.amountKind ? { taxBasis: initial.taxBasis } : {};
      return { ...line, ...changes, ...basis };
    });
    setLines(nextLines);
    setColumnScopes((previous) => ({ ...previous, [key]: scope }));
    setManualColumns((previous) => ({ ...previous, [key]: true }));
  }

  // «Factura vs MESAPAY»: cada renglón del pie contra lo que se guardará.
  const reconcile = useMemo(() => {
    const printedRetentions = [extraction.retefuenteCents, extraction.reteIvaCents, extraction.reteIcaCents];
    return invoiceReconcileRows({
      subtotalCents: extraction.invoiceSubtotalCents,
      discountCents: extraction.invoiceDiscountCents ?? null,
      ivaCents: extraction.invoiceTaxCents,
      incCents: extraction.invoiceIncCents,
      retentionsCents: printedRetentions.some((v) => v != null)
        ? printedRetentions.reduce<number>((sum, v) => sum + (v ?? 0), 0) : null,
      adjustmentCents: extraction.invoiceAdjustmentCents ?? null,
      totalCents: extraction.invoiceTotalCents,
      netPayableCents: extraction.invoiceNetPayableCents ?? null,
    }, {
      listSubtotalCents: resolved.subtotalCents,
      netSubtotalCents: resolved.netCents,
      discountCents: resolved.discountCents,
      ivaCents: resolved.taxCents,
      incCents: extras.incCents,
      retentionsCents: retainedCents,
      adjustmentCents,
      grossTotalCents: invoiceTotalCents,
    });
  }, [extraction, resolved, extras, adjustmentCents, retainedCents, invoiceTotalCents]);
  const suggestedRounding = suggestedRoundingCents(extraction.invoiceTotalCents, grandTotalCents + retainedCents, retainedCents);
  const roundingSuggestion = resolved.complete && suggestedRounding != null && suggestedRounding !== adjustmentCents
    ? suggestedRounding : null;
  const reviewReasons = useMemo(() => {
    const reasons: string[] = [];
    if (reconcile.hasDifferences) reasons.push(t("invRecReasonDifferences"));
    for (const key of ["consumo", "iva"] as const) {
      const column = extraction.taxColumns?.[key];
      if (column && taxColumnNeedsReview(column) && !manualColumns[key]) {
        reasons.push(t("invRecReasonColumn", {
          name: column.header?.trim() || t(key === "iva" ? "invRecColumnIva" : "invRecColumnConsumo"),
        }));
      }
    }
    const arithmetic = lines.filter((l) => l.arithmeticDiffCents != null && l.arithmeticDiffCents !== 0).length;
    if (arithmetic > 0) reasons.push(t("invRecReasonLines", { count: arithmetic }));
    return reasons;
  }, [reconcile.hasDifferences, extraction.taxColumns, manualColumns, lines, t]);
  const needsAck = reviewReasons.length > 0;
  // The acknowledgement is for THESE differences and THESE amounts: any new
  // difference, and any edit of an amount (also moving a retention from one
  // concept to another with the same total), asks again.
  const ackKey = invoiceAckKey({
    rows: reconcile.rows, reasons: reviewReasons, extras, adjustmentCents,
    lines: resolved.lines, orderDiscount: resolved.orderDiscount,
  });
  const [ackedKey, setAckedKey] = useState<string | null>(null);
  const acked = ackedKey === ackKey;
  // Descuentos: avisos, nunca recálculos silenciosos del IVA impreso.
  const taxBeforeDiscount = lines.some((l) => l.taxBeforeDiscount);
  const printedTaxCents = extraction.invoiceTaxCents;
  const discountTaxMismatch = resolved.discountCents > 0 && !taxBeforeDiscount
    && printedTaxCents != null && resolved.complete
    && Math.abs(resolved.taxCents - printedTaxCents) > 100 + 50 * lines.length;
  const unplacedDiscount = discountPrefill.unplacedDiscountCents != null
    && (extraction.invoiceTotalCents == null || mismatch)
    ? discountPrefill.unplacedDiscountCents : null;

  // Resumen emparejado/nuevo: cuántos insumos ya existen vs se crearán
  // (ingredientId != null ⇒ existe). Para que el operador vea qué va a crear.
  // Las líneas «por decidir» no son ni una cosa ni la otra todavía.
  const matchCounts = useMemo(() => {
    const existing = lines.filter((l) => l.ingredientId).length;
    const pending = lines.filter((l) => !l.ingredientId && l.pendingDecision).length;
    return { existing, pending, toCreate: lines.length - existing - pending };
  }, [lines]);

  // Sugerir retenciones con los conceptos activos del comercio (base
  // subtotal/IVA + umbrales UVT). Prellena los tres campos; el operador
  // puede ajustar a mano después.
  const [suggestedLines, setSuggestedLines] = useState<PurchaseRetentionInput[]>();
  const [retSuggestBusy, setRetSuggestBusy] = useState(false);
  async function suggestRetentions() {
    setRetSuggestBusy(true);
    try {
      const r = await fetch("/api/operator/accounting/retenciones", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          subtotalCents: totals.subtotalCents,
          taxCents: totals.taxCents,
        }),
      });
      if (r.ok) {
        const j = (await r.json()) as {
          retefuenteCents: number;
          reteIvaCents: number;
          reteIcaCents: number;
          retentionLines?: PurchaseRetentionInput[];
        };
        setSuggestedLines(j.retentionLines);
        setRetefuentePesos(centsToPesosDigits(j.retefuenteCents) ?? "");
        setReteIvaPesos(centsToPesosDigits(j.reteIvaCents) ?? "");
        setReteIcaPesos(centsToPesosDigits(j.reteIcaCents) ?? "");
      }
    } finally {
      setRetSuggestBusy(false);
    }
  }

  function updateLine(key: number, changes: Partial<InvoiceReviewLine>) {
    if (changes.incAmount !== undefined) {
      const previous = lines.find(line => line.key === key);
      const assigned = pesosDigitsToCents(changes.incAmount) - pesosDigitsToCents(previous?.incAmount ?? "");
      // Moving consumption from the document footer into a line is an
      // allocation, not an additional tax. Consume the unassigned balance.
      if (assigned > 0) setIncPesos(value => centsToPesosDigits(Math.max(0, pesosDigitsToCents(value) - assigned)));
    }
    setLines((prev) =>
      prev.map((l) => {
        if (l.key !== key) return l;
        const base = (changes.qtyMode != null && changes.qtyMode !== l.qtyMode)
          || (changes.unit != null && changes.unit !== l.unit) ? fixReviewPriceAsTotal(l) : l;
        const changed = (k: keyof InvoiceReviewLine) => changes[k] !== undefined && changes[k] !== l[k];
        // A new discount changes the base: an automatic IVA follows it.
        const resetTax = changes.taxAmount === undefined && (
          (["cost", "taxPct", "taxBasis", "incAmount", "amountKind", "discRaw", "discIsPct"] as const).some(changed)
          || (l.amountKind === "unit" && (changes.qty !== undefined || changes.presentations !== undefined)));
        // Hints about what was read stop applying once the operator edits it.
        const edited = (["cost", "discRaw", "discIsPct"] as const).some(changed);
        return { ...base, ...changes, ...(resetTax ? { taxAmount: "" } : {}),
          ...(edited ? { discountFromInvoice: false, discountUnmatched: false } : {}),
          ...(resetTax || changed("taxAmount") ? { taxBeforeDiscount: false } : {}) };
      }),
    );
  }

  function removeLine(key: number) {
    setLines((prev) => prev.filter((l) => l.key !== key));
  }

  function addManualLine() {
    setLines((prev) => [
      ...prev,
      {
        key: ++invLineKeySeq,
        ingredientId: null,
        ingredientName: "",
        measureKind: "count",
        suggestedPresentation: null,
        qtyMode: "direct",
        presentations: "1",
        qty: "",
        unit: BASE_UNIT_SYMBOL.count,
        cost: "",
        taxPct: 0,
        amountKind: "line",
        taxBasis: "net",
        taxBasisManual: true,
        taxAmount: "",
        incAmount: "",
        lowConfidence: false,
        readUnit: null,
        readQty: 0,
      },
    ]);
  }

  async function discard() {
    if (busyRef.current || !window.confirm(t("invReviewConfirmDiscard"))) return;
    busyRef.current = true;
    setBusy(true);
    setErr(null);
    try {
      const response = await fetch(`/api/operator/purchase-invoices/${uploadId}`, { method: "DELETE" });
      if (!response.ok) {
        if (response.status === 409 && await recoverConfirmedOrder()) return;
        setErr(t("errSaveFailed"));
        return;
      }
      onClose();
    } catch {
      setErr(t("errSaveFailed"));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  function closeReview() {
    if (!busyRef.current) onClose();
  }

  /** "allow" sólo en el reenvío de «Guardar de todas formas». */
  function possibleDuplicate(): "check" | "allow" {
    const allow = allowPossibleDuplicate.current;
    allowPossibleDuplicate.current = false;
    return allow ? "allow" : "check";
  }

  // A lost response may hide a committed order. Recover that order before retrying.
  async function recoverConfirmedOrder(): Promise<boolean> {
    try {
      const response = await fetch(`/api/operator/purchase-invoices/${uploadId}`, { cache: "no-store" });
      if (!response.ok) return false;
      const data = await response.json();
      if (data.upload?.status === "confirmed" && typeof data.upload.purchaseOrderId === "string" && data.upload.purchaseOrderId) {
        onConfirmed(data.upload.purchaseOrderId);
        return true;
      }
    } catch {
      // Keep the edited form available; the confirmation endpoint guards retries.
    }
    return false;
  }

  // Aviso «faltan decidir N líneas»: se calcula en vivo y se va solo al decidir.
  const [decideWarn, setDecideWarn] = useState(false);
  const undecidedCount = useMemo(() => undecidedLines(lines, catalog).length, [lines, catalog]);
  // Aviso «confirma los N insumos nuevos»: también en vivo.
  const [newWarn, setNewWarn] = useState(false);
  const newBlockCount = lines.filter(inNewBlock).length;

  // Lo que impide confirmar, UNA sola fuente de verdad (la misma validación de
  // siempre, en el mismo orden): Confirmar actúa sobre el primero y el
  // progreso de la cabecera se deriva de la lista completa, por etapas:
  // decisiones («N de M decisiones pendientes»: pares, líneas por decidir y
  // nombres vacíos) → confirmar los insumos nuevos → completar datos → la
  // casilla de diferencias. «Siguiente pendiente» recorre lo de la etapa.
  const hasSupplier = !!supplier || (creatingSupplier && newSupplierName.trim() !== "");
  const blockers = useMemo(() => reviewBlockers({
    hasSupplier, lines, catalog, unallocatedConsumption, needsAck, acked,
    amountsReady: lines.map((_, index) => resolved.lines[index] != null),
  }), [hasSupplier, lines, catalog, unallocatedConsumption, needsAck, acked, resolved]);
  const pendingDecisionIds = blockers.flatMap((b) => b.kind === "pair" ? [`p:${b.a}-${b.b}`]
    : b.kind === "undecided" ? [`l:${b.key}`] : b.kind === "noName" ? [`n:${b.key}`] : []);
  const fixBlockers = blockers.filter((b) => ["supplier", "noLines", "unallocatedConsumption", "alias", "qty", "amounts"].includes(b.kind));
  const reviewStage: ReviewStage = pendingDecisionIds.length > 0 ? "decide"
    : blockers.some((b) => b.kind === "newBlock") ? "create"
      : fixBlockers.length > 0 ? "fix" : blockers.some((b) => b.kind === "ack") ? "ack" : "done";
  const [seenDecisionIds, setSeenDecisionIds] = useState<string[]>([]);
  const unseenDecisionIds = pendingDecisionIds.filter((id) => !seenDecisionIds.includes(id));
  if (unseenDecisionIds.length > 0) setSeenDecisionIds([...seenDecisionIds, ...unseenDecisionIds]);
  const [hadSteps, setHadSteps] = useState(false);
  if (reviewStage !== "done" && !hadSteps) setHadSteps(true);
  // Destinos de «Siguiente pendiente» que dependen de la etapa (los demás
  // los marca cada componente con la misma condición que el bloqueo).
  const lineTargets = useMemo(() => {
    const targets = new Map<number, "name" | "qty" | "amounts" | "alias">();
    for (const b of blockers) {
      if (b.kind === "noName") targets.set(b.key, "name");
      else if (reviewStage === "fix" && (b.kind === "qty" || b.kind === "amounts" || b.kind === "alias") && !targets.has(b.key)) {
        targets.set(b.key, b.kind);
      }
    }
    return targets;
  }, [blockers, reviewStage]);
  const fixTarget = (kind: ReviewBlocker["kind"]) => reviewStage === "fix" && fixBlockers.some((b) => b.kind === kind);
  const dialogRef = useDialogFocus<HTMLDivElement>();
  const lastTarget = useRef<{ id: string; index: number } | null>(null);

  // Pie: el detalle «Factura vs MESAPAY» se ve de entrada solo en ventanas
  // altas, dentro del pie; en las bajas es una capa sobre las líneas (con su
  // propio scroll) que nunca empuja ni tapa la casilla ni los botones.
  const tallWindow = useMediaQuery("(min-width: 768px) and (min-height: 880px)");
  const [detailChoice, setDetailChoice] = useState<boolean | null>(null);
  const detailOpen = detailChoice ?? tallWindow;
  const detailLayer = detailOpen && !tallWindow;
  const [ackWarn, setAckWarn] = useState(false);
  const ackRef = useRef<HTMLInputElement>(null);

  /** «Siguiente pendiente»: el siguiente destino de la etapa, en orden, con el foco. */
  function goToNextPending() {
    // La capa del detalle taparía el destino: se cierra antes de ir.
    if (detailLayer) {
      setDetailChoice(false);
      requestAnimationFrame(() => requestAnimationFrame(focusNextTarget));
      return;
    }
    focusNextTarget();
  }
  function focusNextTarget() {
    const targets = [...(dialogRef.current?.querySelectorAll<HTMLElement>("[data-review-pending]") ?? [])];
    if (targets.length === 0) return;
    const ids = targets.map((el) => el.dataset.reviewPending ?? "");
    const inside = targets.findIndex((el) => el.contains(document.activeElement));
    const last = lastTarget.current;
    const lastAt = last ? ids.indexOf(last.id) : -1;
    // Tras el último visitado; si ya se resolvió, el que ocupa ahora su lugar.
    const index = inside >= 0 ? (inside + 1) % targets.length
      : lastAt >= 0 ? (lastAt + 1) % targets.length
        : last ? (last.index < targets.length ? last.index : 0) : 0;
    const target = targets[index];
    lastTarget.current = { id: ids[index], index };
    const focusable = target.matches("button, input, textarea, select")
      ? target
      : target.querySelector<HTMLElement>("input:not(:disabled), textarea:not(:disabled), select:not(:disabled), button:not(:disabled)");
    revealTarget(target, focusable);
    focusable?.focus({ preventScroll: true });
  }

  /**
   * Lleva un destino a la vista debajo de los títulos fijos de las columnas
   * (de alto variable): se mide lo que tapan y se desplaza lo justo.
   */
  function revealTarget(target: HTMLElement, control?: HTMLElement | null) {
    const content = contentRef.current;
    if (!content || !content.contains(target)) {
      target.scrollIntoView({ block: "nearest" });
      return;
    }
    target.scrollIntoView({ block: "start" });
    const box = (control ?? target).getBoundingClientRect();
    let covered = content.getBoundingClientRect().top;
    for (const head of content.querySelectorAll<HTMLElement>("[data-sticky-head]")) {
      const h = head.getBoundingClientRect();
      if (h.height > 0 && h.top <= box.top + 1 && h.bottom > covered) covered = h.bottom;
    }
    if (box.top < covered + 8) content.scrollTop -= covered + 8 - box.top;
  }

  // Un aviso deja de mostrarse en cuanto desaparece su causa (la misma lista).
  const ERR_CAUSE: Record<string, ReviewBlocker["kind"][]> = {
    [t("invRecAckRequired")]: ["ack"],
    [t("invDecideErrServer")]: ["undecided"],
    [t("invNewErrUnconfirmed")]: ["newBlock", "pair"],
    [t("invNewErrPairs")]: ["newBlock", "pair"],
    [t("invLineUnallocatedConsumption")]: ["unallocatedConsumption"],
    [t("invReviewErrNoSupplier")]: ["supplier"],
    [t("invReviewErrNoLines")]: ["noLines"],
    [t("invReviewErrNoLineIngredient")]: ["noName"],
    [t("invReviewErrLineQty")]: ["qty"],
    [t("invLineReviewAmounts")]: ["amounts"],
    [t("invAliasUnavailable")]: ["alias"],
  };
  const errCause = err == null ? undefined : ERR_CAUSE[err];
  const shownErr = errCause && !blockers.some((b) => errCause.includes(b.kind)) ? null : err;

  /** Escape solo cierra la capa del detalle (cerrar la revisión, como siempre: ✕ o Cancelar). */
  function onDialogKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    trapTabWithin(event);
    if (event.key === "Escape" && detailLayer && !event.defaultPrevented) {
      event.preventDefault();
      setDetailChoice(false);
    }
  }

  // Modal de verdad. Regla de capas (`modalLayers`): solo la capa modal de
  // más arriba recibe teclado, foco y clics.
  // 1) Mientras la revisión está abierta, lo que queda DETRÁS es inerte. Lista
  //    explícita: la pantalla de Compras (lo que comparte el contenedor
  //    principal con la revisión) y lo marcado `data-behind-modal` (navegación
  //    y franjas del panel, que quedan detrás del velo). Nunca una capa que
  //    se pinta encima (otros diálogos, el aviso «Pidieron la cuenta»). Se
  //    recalcula si se cierra un diálogo que estaba abierto al abrirla.
  // 2) Mientras otra capa modal está encima (un aviso prioritario registrado o
  //    un `<dialog>` modal), la revisión ENTERA es inerte y su trampa de foco y
  //    su observador no actúan; al cerrarse, recupera el control que tenía el foco.
  const overlayRef = useRef<HTMLDivElement>(null);
  // El foco que había al abrir (p. ej., «Cerrar» de un aviso que ya estaba encima).
  const [openingFocus] = useState(() => document.activeElement as HTMLElement | null);
  const coveredRef = useRef(false);
  const lastFocus = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const overlay = overlayRef.current;
    if (!overlay) return;
    const made = new Set<Element>();
    const layered = (el: Element) => el.matches('dialog, [role="dialog"], [role="alertdialog"]')
      || !!el.querySelector('dialog[open], [role="dialog"], [role="alertdialog"]');
    const apply = () => {
      const page = overlay.closest("main") ?? overlay.parentElement;
      const behind: Element[] = [...document.querySelectorAll("[data-behind-modal]")];
      for (let node: Element | null = overlay; node && node !== page && node.parentElement; node = node.parentElement) {
        for (const sibling of node.parentElement.children) {
          if (sibling !== node) behind.push(sibling);
        }
      }
      for (const el of behind) {
        if (made.has(el) || el.hasAttribute("inert") || layered(el) || el instanceof HTMLScriptElement) continue;
        el.setAttribute("inert", "");
        made.add(el);
      }
    };
    apply();
    const observer = new MutationObserver(apply);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      made.forEach((el) => el.removeAttribute("inert"));
    };
  }, []);
  useEffect(() => {
    const root = dialogRef.current;
    const overlay = overlayRef.current;
    if (!root || !overlay) return;
    const unregister = registerModalLayer(root, MODAL_LEVEL.page);
    const covered = () => topModalLayer() !== root || document.querySelector("dialog:modal") != null;
    const sync = () => {
      const now = covered();
      if (now === coveredRef.current) return;
      coveredRef.current = now;
      overlay.inert = now;
      if (!now) {
        const back = lastFocus.current;
        if (back?.isConnected && root.contains(back)) back.focus({ preventScroll: true });
        else restoreLostFocus();
      }
    };
    sync();
    if (coveredRef.current) {
      // Abierta debajo de un aviso: el foco se queda donde estaba, en el aviso.
      const top = topModalLayer();
      const target = openingFocus && top?.contains(openingFocus)
        ? openingFocus : top?.querySelector<HTMLElement>("button:not(:disabled), a[href]");
      target?.focus({ preventScroll: true });
    }
    const stopLayers = subscribeModalLayers(sync);
    // Un `<dialog>` modal que se abre o se cierra, y el control enfocado que
    // desaparece (el foco vuelve a un punto cercano de la revisión).
    const observer = new MutationObserver(() => {
      sync();
      const active = document.activeElement;
      if (!coveredRef.current && (active == null || active === document.body)) restoreLostFocus();
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["open"] });
    return () => {
      stopLayers();
      observer.disconnect();
      unregister();
      overlay.inert = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Al cerrar, el foco vuelve a quien abrió la revisión («Leer factura»), que
  // no es el campo de archivo oculto.
  useEffect(() => () => {
    requestAnimationFrame(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      document.querySelector<HTMLElement>("[data-invoice-upload]")?.focus({ preventScroll: true });
    });
  }, []);
  // Si algo aparece encima (p. ej., un par «parecen el mismo» al renombrar),
  // el control que se está editando sigue a la vista.
  const contentRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const content = contentRef.current;
    const active = document.activeElement as HTMLElement | null;
    if (!content || !active || !content.contains(active)) return;
    const box = active.getBoundingClientRect();
    const view = content.getBoundingClientRect();
    if (box.bottom > view.bottom || box.top < view.top) active.scrollIntoView({ block: "nearest" });
  }, [lines]);
  // Si el control enfocado desaparece (p. ej., «Crear estos N insumos» o un
  // resultado de búsqueda), el foco vuelve a un punto cercano del diálogo y
  // no al documento.
  const focusNeighbors = useRef<{ before: HTMLElement | null; after: HTMLElement | null }>({ before: null, after: null });
  function rememberNeighbors(event: React.FocusEvent<HTMLDivElement>) {
    const root = dialogRef.current;
    if (!root) return;
    const focusables = [...root.querySelectorAll<HTMLElement>(
      'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled)')]
      .filter((el) => el.getClientRects().length > 0);
    const at = focusables.indexOf(event.target as HTMLElement);
    focusNeighbors.current = { before: at > 0 ? focusables[at - 1] : null, after: at >= 0 ? focusables[at + 1] ?? null : null };
    lastFocus.current = event.target as HTMLElement;
  }
  function restoreLostFocus() {
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const root = dialogRef.current;
      // Con una capa encima, el foco es de esa capa.
      if (!root || coveredRef.current || root.contains(document.activeElement)) return;
      const { before, after } = focusNeighbors.current;
      const next = [after, before].find((el) => el?.isConnected && root.contains(el));
      (next ?? root).focus({ preventScroll: !next });
    }));
  }

  // La factura: si no hay archivo o no carga, se dice en vez de dejar un hueco.
  const [evidenceFailed, setEvidenceFailed] = useState(false);
  const hasEvidence = fileUrl.trim() !== "";

  function focusNewBlock() {
    requestAnimationFrame(() => {
      const block = document.querySelector<HTMLElement>('[data-testid="new-ingredients-block"]');
      // El primer control del bloque (el nombre es un textarea), a la vista.
      const control = block?.querySelector<HTMLElement>("textarea, input, button");
      if (block) revealTarget(block, control);
      control?.focus({ preventScroll: true });
    });
  }

  /** Lleva la vista y el foco a la decisión pendiente de una línea. */
  function focusDecision(key: number) {
    requestAnimationFrame(() => {
      const panel = document.querySelector<HTMLElement>(`[data-decision-key="${key}"]`);
      // Debajo de los títulos fijos de la tabla (se mide lo que tapan).
      const control = panel?.querySelector<HTMLElement>("button, input, textarea");
      if (panel) revealTarget(panel, control);
      control?.focus({ preventScroll: true });
    });
  }

  async function confirm() {
    if (busyRef.current || supplierMatchBusy || supplierMatchError) return;
    setErr(null);
    setConflict(null);
    // Lo primero que impide confirmar (la misma lista que el progreso), con
    // el mismo mensaje y el mismo foco de siempre.
    const first = blockers[0];
    if (first) {
      switch (first.kind) {
        case "supplier": setErr(t("invReviewErrNoSupplier")); return;
        case "noLines": setErr(t("invReviewErrNoLines")); return;
        case "unallocatedConsumption": setErr(t("invLineUnallocatedConsumption")); return;
        case "ack":
          // A la casilla (resaltada y con el foco) con el porqué; la diferencia
          // ya está en la franja y la tabla completa en «Ver detalle».
          setErr(t("invRecAckRequired"));
          setAckWarn(true);
          requestAnimationFrame(() => {
            ackRef.current?.scrollIntoView({ block: "nearest" });
            ackRef.current?.focus();
          });
          return;
        // Insumos parecidos: ninguna línea por decidir, ningún nombre nuevo que
        // se parezca a otro sin confirmar. Foco en la primera.
        case "undecided":
          setDecideWarn(true);
          focusDecision(first.key);
          return;
        // Dos líneas nuevas que parecen el mismo insumo: una persona decide si
        // es uno solo o son dos. La segunda vuelve al bloque, donde está el aviso.
        case "pair": {
          const back = new Set(blockers.flatMap((b) => (b.kind === "pair" ? [b.b] : [])));
          setLines((previous) => previous.map((line) => (back.has(line.key) ? { ...line, confirmedNew: false } : line)));
          setNewWarn(true);
          focusNewBlock();
          return;
        }
        // Nada se crea en silencio: los insumos nuevos se confirman en su bloque.
        case "newBlock":
          setNewWarn(true);
          focusNewBlock();
          return;
        case "alias": setErr(t("invAliasUnavailable")); return;
        case "noName": setErr(t("invReviewErrNoLineIngredient")); return;
        case "qty": setErr(t("invReviewErrLineQty")); return;
        case "amounts": setErr(t("invLineReviewAmounts")); return;
      }
    }
    // Validación por línea: insumo, cantidad y costo.
    const payloadLines: {
      sourceLineIndex?: number;
      rememberMatch?: boolean;
      ingredientId: string | null;
      newIngredientName?: string;
      newIngredientMeasureKind?: MeasureKind;
      confirmedNew?: boolean;
      acknowledgedCandidateIds?: string[];
      distinctFromLines?: number[];
      qtyBase: number;
      expectedCostCents: number;
      taxPct: number;
      expectedTaxCents: number;
      expectedIncCents: number;
      listCostCents?: number;
      discountPct?: number | null;
      discountCents?: number | null;
    }[] = [];
    const payloadKeys = lines.map((line) => line.key);
    // Con descuento viajan también lista + descuento (#393). El servidor
    // verifica que reproduzcan EXACTAMENTE el neto: nunca lo descuenta otra vez.
    const withDiscounts = resolved.discountCents > 0;
    for (const [index, l] of lines.entries()) {
      if (l.aliasUnavailable) {
        setErr(t("invAliasUnavailable"));
        return;
      }
      if (!l.ingredientId && !l.ingredientName.trim()) {
        setErr(t("invReviewErrNoLineIngredient"));
        return;
      }
      const qtyBase = reviewLineQtyBase(l);
      if (qtyBase == null) {
        setErr(t("invReviewErrLineQty"));
        return;
      }
      const amounts = resolved.lines[index];
      if (amounts == null || l.taxPct == null) {
        setErr(t("invLineReviewAmounts"));
        return;
      }
      const discountFields = withDiscounts
        ? { listCostCents: amounts.listCents, discountPct: amounts.discountPct, discountCents: amounts.discountCents }
        : {};
      payloadLines.push(
        l.ingredientId
          ? {
              sourceLineIndex: l.sourceLineIndex,
              rememberMatch: l.rememberMatch === true,
              ingredientId: l.ingredientId,
              qtyBase,
              expectedCostCents: amounts.netCents,
              taxPct: l.taxPct,
              expectedTaxCents: amounts.taxCents,
              expectedIncCents: amounts.incCents,
              ...discountFields,
            }
          : {
              ingredientId: null,
              newIngredientName: l.ingredientName.trim(),
              newIngredientMeasureKind: l.measureKind,
              // El texto de la factura: la barrera de parecidos lo revisa y
              // «es nuevo» lo recuerda para este proveedor.
              sourceLineIndex: l.sourceLineIndex,
              ...(l.confirmedNew ? { confirmedNew: true, acknowledgedCandidateIds: (l.acknowledgedIds ?? []).slice(0, 50) } : {}),
              // Otras líneas nuevas confirmadas como insumos distintos de esta.
              ...(l.distinctFromKeys?.length
                ? { distinctFromLines: l.distinctFromKeys.map((key) => payloadKeys.indexOf(key)).filter((i) => i >= 0) }
                : {}),
              qtyBase,
              expectedCostCents: amounts.netCents,
              taxPct: l.taxPct,
              expectedTaxCents: amounts.taxCents,
              expectedIncCents: amounts.incCents,
              ...discountFields,
            },
      );
    }

    busyRef.current = true;
    setBusy(true);
    try {
      const r = await fetch(
        `/api/operator/purchase-invoices/${uploadId}/confirm`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            supplierId: supplier ? supplier.id : null,
            newSupplierName: supplier ? undefined : newSupplierName.trim(),
            newSupplierNit: supplier ? undefined : newSupplierNit.trim() || null,
            lines: payloadLines,
            mode,
            supplierInvoiceNumber: invoiceNumber.trim() || null,
            possibleDuplicate: possibleDuplicate(),
            invoiceDueAt:
              mode === "receive" && dueDate ? dateInputToIso(dueDate) : null,
            incCents: extras.incCents,
            retentionLines: suggestedLines,
            retefuenteCents: extras.retefuenteCents,
            reteIvaCents: extras.reteIvaCents,
            reteIcaCents: extras.reteIcaCents,
            roundingCents: adjustmentCents,
            acknowledgedDifferences: needsAck && acked,
            ...(withDiscounts
              ? { discountPct: resolved.orderDiscount.pct, discountCents: resolved.orderDiscount.cents }
              : {}),
          }),
        },
      );
      const j = await r.json().catch(() => null);
      if (!r.ok) {
        if (j?.error === "not_pending" && await recoverConfirmedOrder()) return;
        const dup = parseDuplicateConflict(j);
        if (dup) {
          setConflict(dup);
          return;
        }
        // Una línea nueva llegó sin la confirmación explícita: vuelve al bloque.
        if (j?.error === "new_ingredient_unconfirmed" && Array.isArray(j.lines)) {
          const keys = new Set((j.lines as { index?: unknown }[]).flatMap((item) =>
            typeof item.index === "number" && payloadKeys[item.index] != null ? [payloadKeys[item.index]] : []));
          setLines((previous) => previous.map((line) => (keys.has(line.key) ? { ...line, confirmedNew: false, pendingDecision: false } : line)));
          setErr(t("invNewErrUnconfirmed"));
          focusNewBlock();
          return;
        }
        // Dos líneas nuevas parecen el mismo insumo (p. ej., otra versión de
        // la pantalla): la segunda vuelve al bloque, con el aviso.
        if (j?.error === "similar_new_lines" && Array.isArray(j.lines)) {
          const keys = new Set((j.lines as { index?: unknown }[]).flatMap((item) =>
            typeof item.index === "number" && payloadKeys[item.index] != null ? [payloadKeys[item.index]] : []));
          setLines((previous) => previous.map((line) => (keys.has(line.key)
            ? { ...line, confirmedNew: false, pendingDecision: false, distinctFromKeys: [] }
            : line)));
          setErr(t("invNewErrPairs"));
          focusNewBlock();
          return;
        }
        // Mientras se revisaba apareció un insumo parecido (otra pestaña,
        // otra factura): esas líneas vuelven a «por decidir».
        if (j?.error === "similar_ingredient" && Array.isArray(j.lines)) {
          const byKey = new Map<number, IngredientCandidate[]>();
          for (const item of j.lines as { index?: unknown; candidates?: unknown }[]) {
            const key = typeof item.index === "number" ? payloadKeys[item.index] : undefined;
            if (key != null && Array.isArray(item.candidates)) byKey.set(key, item.candidates as IngredientCandidate[]);
          }
          setLines((previous) => previous.map((line) => {
            const candidates = byKey.get(line.key);
            return candidates ? applyServerSimilar(line, candidates) : line;
          }));
          setErr(t("invDecideErrServer"));
          const first = lines.find((line) => byKey.has(line.key));
          if (first) focusDecision(first.key);
          return;
        }
        // Sin clave mapeada: el código crudo del servidor, nunca un error mudo.
        const failure = confirmErrorMessage(j?.error, r.status);
        setErr("code" in failure ? t(failure.key, { code: failure.code }) : t(failure.key));
        return;
      }
      if (typeof j?.order?.id !== "string" || !j.order.id) throw new Error("invalid_confirmation_response");
      onConfirmed(j.order.id);
    } catch {
      if (!await recoverConfirmedOrder()) setErr(t("errSaveFailed"));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  // La factura: imagen (clic → otra pestaña) o PDF. Si no carga, se dice.
  const evidenceMedia = (mediaClass: string) => evidenceFailed ? (
    <p role="status" className="p-4 text-xs text-op-muted">{t("invReviewEvidenceUnavailable")}</p>
  ) : isPdf ? (
    <iframe src={fileUrl} title={t("invReviewImageAlt")} className={mediaClass} />
  ) : (
    <a href={fileUrl} target="_blank" rel="noopener noreferrer" className="block min-h-0">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={fileUrl} alt={t("invReviewImageAlt")} className={`${mediaClass} object-contain`}
        onError={() => setEvidenceFailed(true)} />
    </a>
  );

  return (
    <div
      ref={overlayRef}
      // Sin cierre al tocar afuera: es un formulario, y un clic perdido borraba lo digitado.
      // Un clic en el velo tampoco saca el foco del diálogo.
      onMouseDown={(e) => { if (e.target === e.currentTarget) e.preventDefault(); }}
      className="fixed inset-0 z-50 bg-ink/40 flex items-end md:items-center justify-center p-0 md:p-4"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("invReviewTitle")}
        // El foco entra al abrir, el Tab da la vuelta dentro (el fondo es
        // inerte) y vuelve a quien lo abrió al cerrar.
        tabIndex={-1}
        onKeyDown={onDialogKeyDown}
        onFocus={rememberNeighbors}
        onClickCapture={restoreLostFocus}
        onKeyUpCapture={restoreLostFocus}
        // Sin anillo en el contenedor (el foco de entrada es programático; los
        // controles conservan el suyo): la regla global sin capa ganaba a outline-none.
        style={{ outline: "none" }}
        // Aprovecha el alto de la ventana: en un portátil bajo cada línea cuenta.
        className="w-full md:max-w-3xl lg:max-w-[1880px] bg-op-surface rounded-t-3xl md:rounded-3xl border border-op-border max-h-[92dvh] md:max-h-[calc(100dvh-2rem)] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Cabecera baja: título, progreso de las decisiones, la factura y la ✕. */}
        <div className={scrollDialogStickyHeaderOpCompact}>
          <h2 className="font-display text-xl md:text-2xl leading-tight">{t("invReviewTitle")}</h2>
          {((sidePane && hasEvidence) || reviewStage !== "done" || hadSteps) && (
            <div className="max-sm:order-last max-sm:basis-full sm:flex-1 flex flex-wrap items-center sm:justify-end gap-2 min-w-0">
              <InvoiceReviewProgress
                stage={reviewStage}
                pending={pendingDecisionIds.length}
                total={seenDecisionIds.length}
                newToConfirm={newBlockCount}
                hadSteps={hadSteps}
                onNext={goToNextPending}
              />
              {sidePane && hasEvidence && (
                <button type="button" onClick={toggleEvidence} aria-pressed={evidenceOpen}
                  className="mp-btn mp-btn--secondary mp-btn--sm whitespace-nowrap">
                  {evidenceOpen ? t("invReviewEvidenceHide") : t("invReviewEvidenceShow")}
                </button>
              )}
            </div>
          )}
          <button
            type="button"
            onClick={closeReview}
            disabled={busy}
            className="text-op-muted text-sm shrink-0 min-h-[44px] min-w-[44px] -mr-2"
            aria-label={t("cancel")}
          >
            {"✕"}
          </button>
        </div>

        {/* Cuerpo: un solo scroll (las líneas) y, desde lg, la factura fija al
            lado. En ventanas bajas «Ver detalle» se abre como capa aquí. */}
        <div className="relative flex-1 min-h-0 flex">
        {/* `relative`: los textos solo para lectores de pantalla (absolutos) de
            filas lejanas quedan dentro del scroll y no estiran el diálogo. */}
        <div ref={contentRef} data-testid="invoice-review-content" className={`${scrollDialogBodyScroll} relative min-w-0 px-4 md:px-5 pt-3 pb-5`}
          // Al entrar el foco en las líneas, la capa del detalle se cierra: nunca
          // queda un control enfocado debajo de ella.
          onFocus={() => { if (detailLayer) setDetailChoice(false); }}>
        <fieldset disabled={busy} className="min-w-0 space-y-4">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <p className="text-[11px] text-op-muted flex-1 min-w-[16rem]">{t("invReviewHint")}</p>
          {/* Resumen emparejado/nuevo (F4): qué se va a crear de un vistazo */}
          {(matchCounts.existing > 0 || matchCounts.toCreate > 0 || matchCounts.pending > 0) && (
            <div className="flex flex-wrap items-center gap-1.5">
              {matchCounts.existing > 0 && (
                <span className="px-2 h-6 inline-flex items-center rounded-full text-[11px] font-medium bg-[#2E7D32]/15 text-[#2E7D32] whitespace-nowrap">
                  {t("invReviewSummaryExisting", { count: matchCounts.existing })}
                </span>
              )}
              {matchCounts.toCreate > 0 && (
                <span className="px-2 h-6 inline-flex items-center rounded-full text-[11px] font-medium bg-op-info/12 text-op-info whitespace-nowrap">
                  {t("invReviewSummaryNew", { count: matchCounts.toCreate })}
                </span>
              )}
              {matchCounts.pending > 0 && (
                <span className="px-2 h-6 inline-flex items-center rounded-full text-[11px] font-medium bg-terracotta text-bone whitespace-nowrap">
                  {t("invReviewSummaryPending", { count: matchCounts.pending })}
                </span>
              )}
            </div>
          )}
        </div>

        <div className={sidePane || !hasEvidence ? "" : "grid md:grid-cols-2 gap-4 items-start"}>
          {/* Evidencia en el celular y la tableta: arriba, plegable. */}
          {!sidePane && hasEvidence && (
            <div data-testid="invoice-evidence" className="order-1 md:order-2 md:sticky md:top-0 md:self-start z-[1] min-w-0">
              <button
                type="button"
                className="md:hidden mb-2 text-xs font-medium text-terracotta min-h-[44px]"
                onClick={() => setPreviewCompact((c) => !c)}
              >
                {previewCompact ? t("invReviewPreviewExpand") : t("invReviewPreviewCollapse")}
              </button>
              <div className="rounded-2xl border border-op-border overflow-hidden bg-op-bg">
                {evidenceMedia(previewMediaClass)}
                {isPdf && (
                  <a
                    href={fileUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="block px-3 py-2 text-center text-xs font-medium text-op-muted hover:text-ink border-t border-op-border"
                  >
                    {t("invReviewViewPdf")}
                  </a>
                )}
              </div>
            </div>
          )}

          {/* Datos editables: proveedor, número y fecha en una fila si cabe. */}
          <div className="@container order-2 md:order-1 space-y-3 min-w-0">
            <div className="grid gap-3 @2xl:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)_minmax(0,1fr)] @2xl:items-end">
              <div className="space-y-2 min-w-0">
                {/* Encabezado: proveedor */}
                <div className="flex items-center gap-2 flex-wrap">
                  <div className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted">
                    {t("invReviewSupplierSection")}
                  </div>
                  {supplier ? (
                    <MatchStatusChip existing />
                  ) : creatingSupplier ? (
                    <MatchStatusChip existing={false} />
                  ) : null}
                  {extraction.documentType === "cuenta_de_cobro" && (
                    <span className="px-2 h-5 inline-flex items-center rounded-full text-[10px] font-medium border border-op-border bg-op-bg text-op-muted">
                      {t("invReviewDocCuentaCobro")}
                    </span>
                  )}
                </div>
                {extraction.documentType === "cuenta_de_cobro" && (
                  <p className="text-[11px] text-op-muted -mt-1">
                    {t("invReviewDocCuentaCobroHint")}
                  </p>
                )}

                <div data-review-pending={fixTarget("supplier") ? "supplier" : undefined} className="space-y-2">
                {creatingSupplier ? (
                  <>
                    <Field label={t("invReviewNewSupplierName")} required>
                      <input
                        type="text"
                        value={newSupplierName}
                        onChange={(e) => setNewSupplierName(e.target.value)}
                        maxLength={120}
                        className={inputCls}
                      />
                    </Field>
                    <Field label={t("invReviewNewSupplierNit")}>
                      <input
                        type="text"
                        value={newSupplierNit}
                        onChange={(e) => setNewSupplierNit(e.target.value)}
                        maxLength={40}
                        className={inputCls}
                      />
                    </Field>
                    {suppliers.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setCreatingSupplier(false)}
                        className="text-[11px] font-medium text-op-muted hover:text-ink"
                      >
                        {t("invReviewUseExistingSupplier")}
                      </button>
                    )}
                  </>
                ) : (
                  // Proveedor con autocompletado (nombre o NIT). Viene elegido si
                  // la IA lo reconoció; «Crear proveedor» abre el alta de arriba
                  // con lo escrito o, si no se escribió nada, con lo que leyó la IA.
                  <SupplierCombobox
                    id="inv-supplier"
                    suppliers={supplierOptions}
                    value={supplier?.id ?? null}
                    onChange={(id, s) => {
                      if ((id ?? null) === (supplier?.id ?? null)) return;
                      void changeReviewSupplier(s ? { id: s.id, name: s.name, taxId: s.taxId } : null);
                    }}
                    onCreateRequested={(text) => {
                      const typed = splitSupplierText(text);
                      if (supplier) void changeReviewSupplier(null);
                      setNewSupplierName(typed.name || newSupplierName || extraction.supplierName || "");
                      setNewSupplierNit(typed.taxId || newSupplierNit || extraction.supplierNit || "");
                      setCreatingSupplier(true);
                    }}
                    aria-label={t("invReviewSupplierSection")}
                  />
                )}

                </div>
                {supplierMatchBusy && <p role="status" className="text-xs text-op-muted">{t("invAliasLoading")}</p>}
                {supplierMatchError && (
                  <div role="alert" className="text-xs text-danger">
                    {t("invAliasLoadError")}
                    <button type="button" className="mp-btn mp-btn--secondary mp-btn--sm mt-2" onClick={() => { void changeReviewSupplier(supplier, true); }}>
                      {t("invAliasRetry")}
                    </button>
                  </div>
                )}
              </div>
              <Field label={t("invReviewFieldInvoiceNumber")}>
                <input
                  type="text"
                  value={invoiceNumber}
                  onChange={(e) => setInvoiceNumber(e.target.value)}
                  maxLength={80}
                  className={inputCls}
                />
              </Field>
              <Field label={t("invReviewFieldIssueDate")}>
                <input
                  type="date"
                  value={issueDate}
                  onChange={(e) => setIssueDate(e.target.value)}
                  className={inputCls}
                />
              </Field>
            </div>

            <InvoiceTaxColumns columns={reviewColumns} scopes={columnScopes} manual={manualColumns}
              onChange={changeColumnScope} />
          </div>
        </div>

        {/* Líneas: una fila por ítem (si cabe la tabla) o dos líneas, con la
            cabecera fija; lo secundario en «Detalles» de cada fila. */}
        <div className="space-y-2">
          <div className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted pt-1">
            {t("invReviewLinesSection")}
          </div>

          <NewIngredientsBlock lines={lines} catalog={catalog} ingredients={ingredients}
            onChange={updateLine} onRestore={restoreIngredient} nextStep={reviewStage === "create"}
            onConfirm={(keys) => setLines((previous) => confirmNewBlock(previous, new Set(keys)))} />

          <InvoiceReviewLines
            lines={lines}
            currency={currency}
            taxRates={taxRates}
            ingredients={ingredients}
            ingredientsError={ingredientsError}
            onRetryIngredients={retryIngredients}
            onChange={updateLine}
            onRemove={removeLine}
            columns={reviewLineColumns}
            catalog={catalog}
            aiBusy={aiBusy}
            onRestore={restoreIngredient}
            targets={lineTargets}
          />

          <button
            type="button"
            data-review-pending={fixTarget("noLines") ? "add" : undefined}
            onClick={addManualLine}
            className="mp-btn mp-btn--secondary mp-btn--block"
          >
            {t("invReviewAddLine")}
          </button>

          {incompleteAmounts && <p role="status" className="text-xs text-terracotta">{t("invLineReviewAmounts")}</p>}
        </div>

        <div className="@container">
            <div className="grid @3xl:grid-cols-2 gap-3 items-start">
              <div className="space-y-3 min-w-0">
                {/* Descuento del total: se prorratea entre las líneas igual que en
                    el servidor; los totales están en el pie fijo «Factura vs MESAPAY». */}
                <div className="rounded-xl bg-op-bg/50 border border-op-border overflow-hidden">
                  <DiscountControl
                    id="inv-order-discount"
                    label={t("orderDiscountLabel")}
                    raw={orderDiscRaw}
                    isPct={orderDiscIsPct}
                    currency={currency}
                    onChange={(raw, isPct) => {
                      setOrderDiscRaw(raw);
                      setOrderDiscIsPct(isPct);
                      setOrderDiscFromInvoice(false);
                    }}
                    hint={orderDiscFromInvoice ? t("invDiscOrderFromInvoice") : undefined}
                    className="px-3 py-2 border-b border-op-border"
                  />
                </div>

                {unplacedDiscount != null && (
                  <div role="status" className="rounded-xl border border-[#C98A2E]/30 bg-[#C98A2E]/10 p-3 text-[11px] text-[#7F5A1F]">
                    {t("invDiscUnplaced", { amount: formatMoney(unplacedDiscount, { currency, locale, fractionDigits: "auto" }) })}
                  </div>
                )}
                {taxBeforeDiscount && (
                  <div role="status" className="rounded-xl border border-[#C98A2E]/30 bg-[#C98A2E]/10 p-3 text-[11px] text-[#7F5A1F]">
                    {t("invDiscTaxBeforeDiscount")}
                  </div>
                )}
                {discountTaxMismatch && printedTaxCents != null && (
                  <div role="status" className="rounded-xl border border-[#C98A2E]/30 bg-[#C98A2E]/10 p-3 text-[11px] text-[#7F5A1F]">
                    {t("invDiscTaxMismatch", {
                      computed: formatMoney(resolved.taxCents, { currency, locale, fractionDigits: "auto" }),
                      printed: formatMoney(printedTaxCents, { currency, locale, fractionDigits: "auto" }),
                    })}
                  </div>
                )}

                {extraction.notes?.trim() && (
                  <div className="rounded-xl border border-[#C98A2E]/30 bg-[#C98A2E]/10 p-3">
                    <div className="font-mono text-[10px] tracking-[0.15em] uppercase text-[#7F5A1F] mb-0.5">
                      {t("invReviewNotesLabel")}
                    </div>
                    <div className="text-[11px] text-[#7F5A1F]">
                      {extraction.notes}
                    </div>
                  </div>
                )}

              </div>
              <div className="space-y-3 min-w-0">
                {/* Otros impuestos del documento (ERP A3): INC + retenciones. La IA
                    los prellena; el operador los verifica/corrige. INC suma,
                    retenciones restan al total a pagar. */}
                <div className="rounded-xl border border-op-border bg-op-bg/50 p-3 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted">
                      {t("invTaxOtherSection")}
                    </div>
                    {/* Sugerencia con los conceptos ACTIVOS del comercio (umbral
                        UVT incluido) — Contabilidad → Impuestos → Retenciones. */}
                    <button
                      type="button"
                      onClick={suggestRetentions}
                      disabled={retSuggestBusy || totals.subtotalCents <= 0}
                      className="text-[11px] text-terracotta hover:underline disabled:opacity-40 shrink-0"
                    >
                      {retSuggestBusy
                        ? t("invTaxSuggesting")
                        : t("invTaxSuggestRetentions")}
                    </button>
                  </div>
                  {(
                    [
                      ["inc", t("invLineUnassignedInc"), incPesos, setIncPesos],
                      [
                        "retefuente",
                        t("invTaxRetefuente"),
                        retefuentePesos,
                        setRetefuentePesos,
                      ],
                      ["reteiva", t("invTaxReteIva"), reteIvaPesos, setReteIvaPesos],
                      ["reteica", t("invTaxReteIca"), reteIcaPesos, setReteIcaPesos],
                    ] as [string, string, string, (v: string) => void][]
                  ).map(([key, label, value, setter]) => (
                    <div
                      key={key}
                      data-review-pending={key === "inc" && fixTarget("unallocatedConsumption") ? "inc" : undefined}
                      className="flex items-center justify-between gap-2"
                    >
                      <label
                        htmlFor={`invtax-${key}`}
                        className="text-xs text-op-muted"
                      >
                        {label}
                      </label>
                      <MoneyInput
                        id={`invtax-${key}`}
                        value={value}
                        fractionDigits={2}
                        onChange={setter}
                        ariaLabel={label}
                        placeholder="0"
                        className="w-32 min-h-[36px] px-2 rounded-lg border border-op-border bg-op-surface text-sm text-right"
                      />
                    </div>
                  ))}
                  <p className="text-[11px] text-op-muted">{t("invLineIncFooterHint")}</p>
                  {unallocatedConsumption && <p role="alert" className="text-xs text-danger">{t("invLineUnallocatedConsumption")}</p>}
                  {retainedCents > 0 ? (
                    // Con retenciones: el total de la factura, lo que practicas
                    // y el neto a pagar al proveedor (restadas una sola vez).
                    <div className="border-t border-op-border pt-2 space-y-1 text-sm tabular-nums">
                      <div className="flex items-center justify-between">
                        <span>{t("invRecInvoiceTotal")}</span>
                        <span>{formatMoney(invoiceTotalCents, { currency, locale, fractionDigits: "auto" })}</span>
                      </div>
                      <div className="flex items-center justify-between text-op-muted">
                        <span>{t("invRecRetentions")}</span>
                        <span>{`− ${formatMoney(retainedCents, { currency, locale, fractionDigits: "auto" })}`}</span>
                      </div>
                      <div className="flex items-center justify-between font-medium">
                        <span>{t("invRecNetPayable")}</span>
                        <span>{formatMoney(payableCents, { currency, locale, fractionDigits: "auto" })}</span>
                      </div>
                      <p className="text-[10px] text-op-muted">{t("invTaxRetentionNote")}</p>
                    </div>
                  ) : (
                    <div className="flex items-center justify-between border-t border-op-border pt-2 text-sm font-medium">
                      <span>{t("invTaxGrandTotal")}</span>
                      <span>{formatMoney(payableCents, { currency, locale, fractionDigits: "auto" })}</span>
                    </div>
                  )}
                </div>

                {/* Switch borrador / recibir (D5) */}
                <div className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted pt-1">
                  {t("invReviewModeSection")}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  {(
                    [
                      ["draft", t("invReviewModeDraft")],
                      ["receive", t("invReviewModeReceive")],
                    ] as ["draft" | "receive", string][]
                  ).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      onClick={() => changeMode(value)}
                      className={
                        "min-h-[44px] px-2 rounded-xl border text-sm font-medium transition-colors " +
                        (mode === value
                          ? "border-ink bg-ink text-bone"
                          : "border-op-border bg-op-bg hover:bg-op-surface")
                      }
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {mode === "receive" && (
                  <Field label={t("invReviewDueDateLabel")}>
                    <input
                      type="date"
                      value={dueDate}
                      onChange={(e) => setDueDate(e.target.value)}
                      className={inputCls}
                    />
                  </Field>
                )}
              </div>
            </div>
        </div>
        </fieldset>
        </div>

        {/* Escritorio: la factura fija al lado, sin scroll propio. Oculta se
            queda montada (un PDF conserva su página al volver a mostrarlo). */}
        {sidePane && hasEvidence && (
          <aside data-testid="invoice-evidence" aria-label={t("invReviewImageAlt")} hidden={!evidenceOpen}
            className="w-[clamp(280px,30%,480px)] shrink-0 flex flex-col gap-2 border-l border-op-border bg-op-bg/40 p-3">
            <div className="flex-1 min-h-0 flex flex-col rounded-xl border border-op-border overflow-hidden bg-op-bg [&>*]:flex-1 [&>*]:min-h-0">
              {evidenceMedia("w-full h-full")}
            </div>
            {!evidenceFailed && (
              <a
                href={fileUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-center text-xs font-medium text-op-muted hover:text-op-text"
              >
                {isPdf ? t("invReviewViewPdf") : t("invReviewEvidenceOpen")}
              </a>
            )}
          </aside>
        )}

        {/* Ventanas bajas: «Factura vs MESAPAY» completo como capa sobre las
            líneas, acotada al alto del cuerpo y con su propio scroll; el pie
            (casilla y botones) sigue a la vista. */}
        {detailOpen && !tallWindow && (
          <div data-testid="invoice-reconcile-layer"
            className="absolute inset-x-0 bottom-0 z-30 max-h-full overflow-y-auto border-t border-op-border bg-op-surface px-4 md:px-5 py-2.5 shadow-[0_-12px_24px_-12px_rgba(0,0,0,0.35)]">
            {/* Mientras se guarda o se descarta, nada de aquí se puede cambiar. */}
            <fieldset disabled={busy} className="min-w-0">
              <InvoiceReconcileDetail
                rows={reconcile.rows}
                currency={currency}
                reasons={reviewReasons}
                adjustmentCents={adjustmentCents}
                onClearRounding={() => setAdjustmentCents(0)}
              />
            </fieldset>
          </div>
        )}
        </div>

        {/* Pie fijo, fuera del scroll: en una ventana baja, UNA franja con el
            estado de «Factura vs MESAPAY» (la tabla completa en «Ver
            detalle»), la casilla cuando hay diferencias y los botones. */}
        <fieldset
          disabled={busy}
          data-testid="invoice-review-footer"
          className="min-w-0 shrink-0 border-t border-op-border bg-op-surface px-4 md:px-5 pt-2 pb-[calc(0.5rem+env(safe-area-inset-bottom,0px))] md:pb-2.5 space-y-1.5 shadow-[0_-10px_18px_-14px_rgba(0,0,0,0.35)]"
        >
          {detailOpen && tallWindow && (
            <InvoiceReconcileDetail
              rows={reconcile.rows}
              currency={currency}
              reasons={reviewReasons}
              adjustmentCents={adjustmentCents}
              onClearRounding={() => setAdjustmentCents(0)}
            />
          )}

          {decideWarn && undecidedCount > 0 && (
            <div role="alert" className="text-xs text-danger">{t("invDecideErrPending", { count: undecidedCount })}</div>
          )}
          {newWarn && newBlockCount > 0 && undecidedCount === 0 && (
            <div role="alert" className="text-xs text-danger">{t("invNewErrPending", { count: newBlockCount })}</div>
          )}
          {shownErr && <div role="alert" className="text-xs text-danger">{shownErr}</div>}
          {duplicate && (
            <DuplicateDocumentAlert
              code={duplicate.code}
              existing={duplicate.existing}
              currency={currency}
              busy={busy}
              onConfirm={() => {
                allowPossibleDuplicate.current = true;
                void confirm();
              }}
            />
          )}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <div className="min-w-0 flex-1 basis-[18rem]">
              <InvoiceReconcileStatus
                rows={reconcile.rows}
                currency={currency}
                needsAck={needsAck}
                reasons={reviewReasons}
                expanded={detailOpen}
                onToggle={() => setDetailChoice(!detailOpen)}
                roundingSuggestion={roundingSuggestion}
                onUseRounding={() => { if (roundingSuggestion != null) setAdjustmentCents(roundingSuggestion); }}
              />
            </div>
            {needsAck && (
              <InvoiceReconcileAck
                acked={acked}
                warn={ackWarn}
                isNextStep={reviewStage === "ack"}
                inputRef={ackRef}
                onAck={(value) => {
                  setAckedKey(value ? ackKey : null);
                  if (value) {
                    setAckWarn(false);
                    setErr((current) => (current === t("invRecAckRequired") ? null : current));
                  }
                }}
              />
            )}
            <div className="flex flex-wrap items-center justify-end gap-2 w-full sm:w-auto sm:ml-auto">
              <button
                type="button"
                onClick={discard}
                disabled={busy}
                className="mr-auto sm:mr-0 min-h-[44px] px-3 rounded-full text-sm font-medium text-danger hover:bg-danger/10 disabled:opacity-40 whitespace-nowrap"
              >
                {t("invReviewDiscard")}
              </button>
              <button
                type="button"
                onClick={closeReview}
                className="mp-btn mp-btn--secondary whitespace-nowrap"
              >
                {t("cancel")}
              </button>
              <button
                type="button"
                onClick={confirm}
                disabled={busy || supplierMatchBusy || supplierMatchError}
                className="mp-btn mp-btn--primary whitespace-nowrap"
              >
                {busy ? t("invReviewConfirming") : t("invReviewConfirm")}
              </button>
            </div>
          </div>
        </fieldset>
      </div>
    </div>
  );
}

/* ─────────────────────── Detalle de la orden (sheet) ───────────────── */

function OrderDetailSheet({
  orderId,
  currency,
  position = null,
  onPrev = null,
  onNext = null,
  suspended = false,
  onClose,
  onChanged,
}: {
  orderId: string;
  currency: string;
  /** «3 de 28»: posición global en la lista filtrada (null si no aplica). */
  position?: { pos: number; total: number } | null;
  /** Compra anterior/siguiente según la lista visible; null deshabilita. */
  onPrev?: (() => void) | null;
  onNext?: (() => void) | null;
  /** Otro sheet encima: los atajos de teclado del detalle no disparan. */
  suspended?: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const t = useTranslations("opErp");
  const locale = useLocale() as Locale;
  const [order, setOrder] = useState<OrderDetail | null>(null);
  const [loadErr, setLoadErr] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [okMsg, setOkMsg] = useState<string | null>(null);
  // Edición de borrador (notas + entrega esperada) — spec: solo en draft.
  const [editing, setEditing] = useState(false);
  const [notesDraft, setNotesDraft] = useState("");
  const [expectedDraft, setExpectedDraft] = useState("");
  // Recepción (D3): sheet encima del detalle; reloadKey fuerza el refetch
  // tras recibir (los movements cambiaron en el server).
  const [receiveOpen, setReceiveOpen] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  // CxP (F3): formulario de abono desplegable dentro del detalle.
  const [payOpen, setPayOpen] = useState(false);
  const lineTaxText = useLineTaxText();
  const retentionRows = useRetentionRows();

  // Atajos con el detalle abierto: ←/→ pasan a la compra vecina de la lista
  // visible y Esc cierra. No disparan con el foco en un campo, con
  // modificadores, con otro sheet encima (`suspended`) ni mientras se edita
  // el borrador, se abona o se recibe (mismo criterio que el clic afuera).
  // ↑/↓ quedan libres: son el scroll del panel. (Ver purchaseListNav.)
  const onNavKey = useEffectEvent((e: KeyboardEvent) => {
    const action = detailNavAction(e, { suspended: suspended || editing || payOpen || receiveOpen });
    if (action === "close") {
      e.preventDefault();
      onClose();
    } else if (action === "prev" && onPrev) {
      e.preventDefault();
      onPrev();
    } else if (action === "next" && onNext) {
      e.preventDefault();
      onNext();
    }
  });
  useEffect(() => {
    const handler = (e: KeyboardEvent) => onNavKey(e);
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch(`/api/operator/purchase-orders/${orderId}`);
        if (!r.ok) throw new Error("load_failed");
        const j = await r.json();
        if (!cancelled) setOrder(j.order as OrderDetail);
      } catch {
        if (!cancelled) setLoadErr(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [orderId, reloadKey]);

  async function patch(body: Record<string, unknown>): Promise<boolean> {
    setErr(null);
    setOkMsg(null);
    setBusy(true);
    const r = await fetch(`/api/operator/purchase-orders/${orderId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    setBusy(false);
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      setErr(
        j.error === "wrong_status" ? t("errWrongStatus") : t("errSaveFailed"),
      );
      return false;
    }
    const j = await r.json();
    // El PATCH devuelve la orden SIN includes — merge sobre el detalle
    // cargado para conservar supplier/items/movements.
    setOrder((prev) =>
      prev ? { ...prev, ...(j.order as Partial<OrderDetail>) } : prev,
    );
    onChanged();
    return true;
  }

  function markSent() {
    void patch({ action: "mark_sent" });
  }

  function cancelOrder() {
    if (!window.confirm(t("confirmCancelOrder"))) return;
    void patch({ action: "cancel" });
  }

  function startEdit() {
    if (!order) return;
    setNotesDraft(order.notes ?? "");
    setExpectedDraft(isoToDateInput(order.expectedAt));
    setEditing(true);
  }

  async function saveEdit() {
    const ok = await patch({
      action: "edit",
      notes: notesDraft.trim() || null,
      expectedAt: expectedDraft ? dateInputToIso(expectedDraft) : null,
    });
    if (ok) setEditing(false);
  }

  // Reversar un abono (CxP · F3). Refresca el detalle para traer los saldos
  // frescos y el historial actualizado; avisa a la lista de "por pagar".
  async function deletePayment(paymentId: string) {
    if (!window.confirm(t("confirmDeletePayment"))) return;
    setErr(null);
    setOkMsg(null);
    setBusy(true);
    const r = await fetch(
      `/api/operator/purchase-orders/${orderId}/payments/${paymentId}`,
      { method: "DELETE" },
    );
    setBusy(false);
    if (!r.ok) {
      setErr(t("errSaveFailed"));
      return;
    }
    setReloadKey((k) => k + 1);
    onChanged();
  }

  // Si la OC ya se recibió (completa), el costo real recibido manda; si no,
  // el esperado. Cada línea aporta su costo NETO + su IVA.
  const useReceived = order?.status === "received";
  const detailLines = (order?.items ?? []).map((it) => ({
    costCents: useReceived ? it.receivedCostCents : it.expectedCostCents,
    taxPct: it.taxPct,
    taxCents: (useReceived ? receivedPurchaseLineAmounts(it) : purchaseLineAmounts(it)).taxCents,
  }));
  // Total bruto (neto + IVA) — para WhatsApp/impresión.
  const detailTotals = purchaseOrderTotals(order ?? { items: [] }, useReceived ? "received" : "expected");
  const total = detailTotals.totalCents;
  // Retenciones por tipo cuando suman lo mostrado (orden completa o
  // esperado); si no, una sola fila «Retenciones».
  const kindRows = retentionRows(order ?? {});
  const detailRetentionRows = kindRows.reduce((sum, r) => sum + r.cents, 0) === detailTotals.retentionsCents
    ? kindRows
    : [{ label: t("invLineRetentions"), cents: detailTotals.retentionsCents }];
  // Descuentos del proveedor (#393): "Subtotal / Descuento" como la factura.
  // Solo mientras los costos mostrados son los de la orden (si se recibió a
  // otro costo, la lista de la orden ya no explica ese neto).
  const detailDiscount = (() => {
    const items = order?.items ?? [];
    const sameCost = items.every((it) => !useReceived || it.receivedCostCents === it.expectedCostCents);
    const discount = items.reduce(
      (sum, it) => sum + Math.max(0, (it.listCostCents ?? it.expectedCostCents) - it.expectedCostCents),
      0,
    );
    return sameCost && discount > 0 ? { discountCents: discount, listSubtotalCents: detailTotals.subtotalCents + discount } : null;
  })();

  // Enviar (WhatsApp/imprimir) marca `sent` si aún es borrador — optimista
  // y fire-and-forget: el envío ya salió, el server solo lo registra (D6).
  function markSentIfDraft() {
    if (!order || order.status !== "draft") return;
    setOrder((prev) =>
      prev && prev.status === "draft"
        ? { ...prev, status: "sent", sentAt: new Date().toISOString() }
        : prev,
    );
    onChanged();
    void fetch(`/api/operator/purchase-orders/${orderId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "mark_sent" }),
    }).catch(() => {});
  }

  /** Texto de la orden para WhatsApp (D6). */
  function buildWaText(o: OrderDetail): string {
    return [
      t("waHeader", { number: t("poNumber", { number: padNumber(o.number) }) }),
      "",
      ...o.items.map((it) => orderLineText(it, locale)),
      ...(o.notes ? ["", o.notes] : []),
      "",
      `${t("orderTotalLabel")}: ${formatMoney(total, { currency, locale, fractionDigits: "auto" })}`,
    ].join("\n");
  }

  /** Vista imprimible: ventana nueva con HTML mínimo + window.print()
   *  (el detalle es un sheet sobre la lista — imprimir la página entera
   *  arrastraría el fondo; mismo espíritu que los PrintButton existentes). */
  function printOrder() {
    if (!order) return;
    const title = t("poNumber", { number: padNumber(order.number) });
    const rows = order.items
      .map(
        (it) =>
          `<tr><td>${escapeHtml(orderLineText(it, locale))}</td>` +
          `<td class="num">${escapeHtml(
            formatMoney((useReceived ? receivedPurchaseLineAmounts(it) : purchaseLineAmounts(it)).totalCents, { currency, locale, fractionDigits: "auto" }),
          )}</td></tr>`,
      )
      .join("");
    // Pie: si hay IVA, desglose Subtotal + IVA + Total; si no, solo Total.
    const printTotals = detailTotals;
    const totalRow = (label: string, cents: number) =>
      `<tr><td>${escapeHtml(label)}</td>` +
      `<td class="num">${escapeHtml(
        formatMoney(cents, { currency, locale, fractionDigits: "auto" }),
      )}</td></tr>`;
    const printTotalsRows = totalRow(t("subtotalLabel"), detailDiscount?.listSubtotalCents ?? printTotals.subtotalCents)
      + (detailDiscount ? totalRow(t("discountLabel"), -detailDiscount.discountCents) : "")
      + (printTotals.taxCents > 0 ? totalRow(t("taxLabel"), printTotals.taxCents) : "")
      + (printTotals.incCents > 0 ? totalRow(t("invTaxInc"), printTotals.incCents) : "")
      + (printTotals.retentionsCents > 0
        ? detailRetentionRows.map((r) => totalRow(r.label, -r.cents)).join("")
        : "")
      + (printTotals.roundingCents !== 0 ? totalRow(t("invRecAdjustment"), printTotals.roundingCents) : "")
      + totalRow(t("orderTotalLabel"), printTotals.totalCents);
    const meta = [
      `${t("fieldSupplier")}: ${order.supplier.name}`,
      order.supplier.phone,
      formatDate(order.createdAt, { locale }),
      order.expectedAt
        ? `${t("fieldExpectedAt")}: ${formatDate(order.expectedAt, {
            locale,
            timeStyle: undefined,
          })}`
        : null,
    ]
      .filter(Boolean)
      .map((line) => `<div>${escapeHtml(line as string)}</div>`)
      .join("");
    const html =
      `<!doctype html><html><head><meta charset="utf-8"/>` +
      `<title>${escapeHtml(title)}</title><style>` +
      `body{font-family:ui-sans-serif,system-ui,sans-serif;font-size:13px;` +
      `color:#111;margin:24px;}h1{font-size:18px;margin:0 0 4px;}` +
      `.meta{color:#555;margin-bottom:16px;line-height:1.5;}` +
      `table{width:100%;border-collapse:collapse;}` +
      `td,th{padding:6px 4px;border-bottom:1px solid #ddd;text-align:left;}` +
      `.num{text-align:right;white-space:nowrap;}` +
      `tfoot td{font-weight:600;border-bottom:none;}` +
      `.notes{margin-top:12px;color:#555;white-space:pre-wrap;}` +
      `</style></head><body>` +
      `<h1>${escapeHtml(title)}</h1><div class="meta">${meta}</div>` +
      `<table><tbody>${rows}</tbody><tfoot>` +
      printTotalsRows +
      `</tfoot></table>` +
      (order.notes
        ? `<div class="notes">${escapeHtml(order.notes)}</div>`
        : "") +
      `</body></html>`;
    const w = window.open("", "_blank");
    if (!w) return;
    w.document.write(html);
    w.document.close();
    w.focus();
    w.print();
    markSentIfDraft();
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-ink/40 flex items-end md:items-center justify-center p-0 md:p-6"
      // El detalle es de consulta y cierra al tocar afuera; mientras se
      // edita el borrador o se registra un abono NO, porque un clic perdido
      // borraba lo digitado.
      onClick={() => {
        if (!editing && !payOpen) onClose();
      }}
    >
      <div
        className="flex flex-col overflow-hidden w-full md:max-w-xl bg-op-surface rounded-t-3xl md:rounded-3xl border border-op-border max-h-[92dvh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Recorrido de la lista: «3 de 28» + flechas (también para quien no
            usa teclado, p. ej. en el celular). Fuera del bloque que carga,
            para que las flechas no salten bajo el mouse al cambiar de
            compra. En los extremos la flecha se deshabilita: sin dar la
            vuelta ni saltar de página. */}
        {(position || onPrev || onNext) && (
          <div className="shrink-0 flex items-center justify-end gap-0.5 px-3 pt-2">
            <button
              type="button"
              onClick={onPrev ?? undefined}
              disabled={!onPrev}
              aria-label={t("plDetailPrev")}
              title={t("plDetailPrev")}
              className="min-h-[44px] min-w-[40px] rounded-full text-base text-op-muted hover:text-ink disabled:opacity-30 disabled:hover:text-op-muted"
            >
              {"‹"}
            </button>
            {position && (
              <span aria-live="polite" className="font-mono text-[10px] tabular whitespace-nowrap text-op-muted">
                {t("plDetailPosition", { pos: position.pos, total: position.total })}
              </span>
            )}
            <button
              type="button"
              onClick={onNext ?? undefined}
              disabled={!onNext}
              aria-label={t("plDetailNext")}
              title={t("plDetailNext")}
              className="min-h-[44px] min-w-[40px] rounded-full text-base text-op-muted hover:text-ink disabled:opacity-30 disabled:hover:text-op-muted"
            >
              {"›"}
            </button>
          </div>
        )}
        {/* La cabecera (con la ✕) está también mientras carga o si falla. */}
        <div className={scrollDialogStickyHeaderOpGap2}>
          <div className="flex items-center gap-2 min-w-0">
            {!loadErr && order !== null && (
              <>
                <h2 className="font-display text-2xl shrink-0">
                  {t("poNumber", { number: padNumber(order.number) })}
                </h2>
                <StatusChip status={order.status} />
              </>
            )}
          </div>
          <div className="flex items-center shrink-0 -mt-1 -mr-2">
            {!loadErr && order !== null && order.status === "draft" && !editing && (
              <button
                type="button"
                onClick={startEdit}
                className="min-h-[44px] px-3 rounded-full text-[11px] font-medium text-op-muted hover:text-ink"
              >
                {t("edit")}
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="text-op-muted text-sm min-h-[44px] min-w-[44px]"
              aria-label={t("closeSheet")}
            >
              {"✕"}
            </button>
          </div>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-5 pt-4 pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))] md:pb-5">
        {loadErr ? (
          <div className="text-xs text-danger">{t("errLoadFailed")}</div>
        ) : order === null ? (
          <div className="py-6 text-center text-sm text-op-muted">
            {t("loading")}
          </div>
        ) : (
          <>
            

            <div className="text-sm font-medium mb-0.5 truncate">
              {order.supplier.name}
            </div>
            <div className="text-[11px] text-op-muted">
              {[
                order.supplier.phone,
                order.supplier.paymentTermsDays == null
                  ? t("termsCash")
                  : t("termsDays", { count: order.supplier.paymentTermsDays }),
              ]
                .filter(Boolean)
                .join(" · ")}
            </div>
            <div className="text-[11px] text-op-muted mt-0.5">
              {[
                formatDate(order.createdAt, { locale }),
                order.createdBy?.name ?? null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </div>
            {/* Hitos del ciclo (solo los que aplican) */}
            <div className="text-[11px] text-op-muted mt-0.5">
              {[
                order.expectedAt
                  ? `${t("fieldExpectedAt")}: ${formatDate(order.expectedAt, {
                      locale,
                      timeStyle: undefined,
                    })}`
                  : null,
                order.sentAt
                  ? `${t("statusSent")}: ${formatDate(order.sentAt, { locale })}`
                  : null,
                order.receivedAt
                  ? `${t("statusReceived")}: ${formatDate(order.receivedAt, {
                      locale,
                    })}`
                  : null,
                order.canceledAt
                  ? `${t("statusCanceled")}: ${formatDate(order.canceledAt, {
                      locale,
                    })}`
                  : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </div>
            {order.notes && !editing && (
              <div className="text-[11px] text-op-muted mt-1">
                {order.notes}
              </div>
            )}

            {editing && (
              <div className="mt-3 rounded-2xl border border-op-border bg-op-bg/50 p-4 space-y-3">
                <Field label={t("fieldExpectedAt")}>
                  <input
                    type="date"
                    value={expectedDraft}
                    onChange={(e) => setExpectedDraft(e.target.value)}
                    className={inputCls}
                  />
                </Field>
                <Field label={t("fieldNotes")}>
                  <textarea
                    value={notesDraft}
                    onChange={(e) => setNotesDraft(e.target.value)}
                    maxLength={1000}
                    rows={2}
                    className="w-full px-3 py-2 rounded-lg border border-op-border bg-op-bg text-sm focus:outline-none focus:border-op-text/40"
                  />
                </Field>
                <div className="flex items-center justify-end gap-3">
                  <button
                    type="button"
                    onClick={() => setEditing(false)}
                    className="mp-btn mp-btn--secondary"
                  >
                    {t("cancel")}
                  </button>
                  <button
                    type="button"
                    onClick={saveEdit}
                    disabled={busy}
                    className="mp-btn mp-btn--primary"
                  >
                    {busy ? t("saving") : t("save")}
                  </button>
                </div>
              </div>
            )}

            <div className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted mt-4 mb-2">
              {t("linesTitle")}
            </div>
            <div className="border border-op-border rounded-2xl overflow-hidden">
              {order.items.map((it) => {
                const kind = it.ingredient.measureKind;
                const composition =
                  it.supplierItem && it.presentations != null
                    ? [
                        `${it.presentations} × ${it.supplierItem.presentationLabel}`,
                        formatBaseQty(it.qtyOrderedBase, kind, locale),
                      ].join(" · ")
                    : formatBaseQty(it.qtyOrderedBase, kind, locale);
                return (
                  <div
                    key={it.id}
                    className="px-3 py-2 border-b border-op-border last:border-b-0"
                  >
                    <div className="flex items-center gap-3">
                      <div className="flex-1 min-w-0">
                        <div className="text-sm font-medium truncate">
                          {it.ingredient.name}
                        </div>
                        <div className="text-[11px] text-op-muted mt-0.5 truncate">
                          {composition}
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <div className="text-sm font-medium tabular-nums">
                          {formatMoney(purchaseLineAmounts(it).totalCents, {
                            currency,
                            locale,
                            fractionDigits: "auto",
                          })}
                        </div>
                        {(it.taxPct > 0 || it.expectedIncCents > 0) && (
                          <div className="text-[11px] text-op-muted mt-0.5 tabular-nums">
                            {lineTaxText(it.taxPct, purchaseLineAmounts(it).incCents, currency)}
                          </div>
                        )}
                        {/* Acumulado de recepciones — solo lectura (la
                            recepción llega en A2.4). */}
                        {it.receivedQtyBase > 0 && (
                          <div className="text-[11px] text-ok mt-0.5 tabular-nums">
                            {`${t("receivedLabel")}: ${formatBaseQty(
                              it.receivedQtyBase,
                              kind,
                              locale,
                            )} · ${formatMoney(receivedPurchaseLineAmounts(it).totalCents, {
                              currency,
                              locale,
                              fractionDigits: "auto",
                            })}`}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
              <TaxBreakdown
                lines={detailLines}
                currency={currency}
                totalLabel={t("orderTotalLabel")}
                incCents={detailTotals.incCents}
                retainedCents={detailTotals.retentionsCents}
                roundingCents={detailTotals.roundingCents}
                retentionRows={detailRetentionRows}
                discountCents={detailDiscount?.discountCents}
                listSubtotalCents={detailDiscount?.listSubtotalCents}
              />
            </div>

            {/* Historial de recepciones (libro purchase_in de esta OC) */}
            {order.movements.length > 0 && (
              <>
                <div className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted mt-4 mb-2">
                  {t("receptionsCount", { count: order.movements.length })}
                </div>
                <div className="border border-op-border rounded-2xl overflow-hidden">
                  {order.movements.map((m) => (
                    <div
                      key={m.id}
                      className="flex items-center gap-3 px-3 py-2 border-b border-op-border last:border-b-0"
                    >
                      <div className="flex-1 min-w-0">
                        <div className="text-sm font-medium truncate">
                          {m.ingredient.name}
                        </div>
                        <div className="text-[11px] text-op-muted mt-0.5 truncate">
                          {[
                            formatDate(m.createdAt, { locale }),
                            m.createdBy?.name ?? null,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <div className="text-sm font-medium tabular-nums text-ok">
                          {`+${formatBaseQty(
                            m.qtyBase,
                            m.ingredient.measureKind,
                            locale,
                          )}`}
                        </div>
                        <div className="text-[11px] text-op-muted tabular-nums">
                          {formatMoney(m.valueCents, { currency, locale, fractionDigits: "auto" })}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}

            {/* Factura subida (A2.5): evidencia PDF/foto que originó la OC. */}
            {order.invoiceUploads.length > 0 && (
              <>
                <div className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted mt-4 mb-2">
                  {t("invoiceEvidence")}
                </div>
                <div className="border border-op-border rounded-2xl overflow-hidden">
                  {order.invoiceUploads.map((u) => (
                    <a
                      key={u.id}
                      href={u.fileUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex items-center justify-between gap-3 px-3 py-2 border-b border-op-border last:border-b-0 hover:bg-op-bg"
                    >
                      <span className="text-sm truncate">
                        {formatDate(u.createdAt, { locale })}
                      </span>
                      <span className="text-sm font-medium text-terracotta shrink-0">
                        {t("viewInvoice")}
                      </span>
                    </a>
                  ))}
                </div>
              </>
            )}

            {/* CxP (F3): saldo + abonos. Solo OCs con mercancía recibida
                tienen cuenta por pagar (mismo gate del server). */}
            {(order.status === "received" ||
              order.status === "partially_received") &&
              (() => {
                // Total bruto de la CxP = Σ bruto de lo recibido (neto + IVA),
                // igual que el server. El esperado no cuenta para el saldo.
                const cxpTotals = purchaseOrderTotals(order, "received");
                const cxpTotal = cxpTotals.totalCents;
                const balance = cxpTotal - order.paidCents;
                return (
                  <div className="mt-4">
                    <div className="flex items-center justify-between mb-2">
                      <span className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted">
                        {t("cxpSectionTitle")}
                      </span>
                      {balance <= 0 ? (
                        <PayStatusChip status="paid" />
                      ) : order.paidCents > 0 ? (
                        <PayStatusChip status="partial" />
                      ) : null}
                    </div>
                    <div className="border border-op-border rounded-2xl overflow-hidden">
                      <div className="flex items-center justify-between px-3 py-1.5 border-b border-op-border">
                        <span className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted">
                          {t("cxpTotalLabel")}
                        </span>
                        <span className="text-sm tabular-nums">
                          {formatMoney(cxpTotal, { currency, locale, fractionDigits: "auto" })}
                        </span>
                      </div>
                      {cxpTotals.retentionsCents > 0 && (
                        <div className="px-3 py-1 border-b border-op-border text-[10px] text-op-muted" data-testid="cxp-retained">
                          {t("poCxpRetainedHint", { amount: formatMoney(cxpTotals.retentionsCents, { currency, locale, fractionDigits: "auto" }) })}
                        </div>
                      )}
                      <div className="flex items-center justify-between px-3 py-1.5 border-b border-op-border">
                        <span className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted">
                          {t("cxpPaidLabel")}
                        </span>
                        <span className="text-sm tabular-nums">
                          {formatMoney(order.paidCents, { currency, locale, fractionDigits: "auto" })}
                        </span>
                      </div>
                      <div className="flex items-center justify-between px-3 py-1.5">
                        <span className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted">
                          {t("cxpBalanceLabel")}
                        </span>
                        <span className="text-sm font-medium tabular-nums">
                          {formatMoney(balance, { currency, locale, fractionDigits: "auto" })}
                        </span>
                      </div>
                    </div>

                    {/* Saldo a favor del proveedor (notas crédito): se ofrece aplicarlo. */}
                    {balance > 0 && (
                      <SupplierCreditOffer
                        supplierId={order.supplier.id}
                        doc={{ kind: "purchase", id: order.id, outstandingCents: balance }}
                        currency={currency}
                        onApplied={() => {
                          setReloadKey((k) => k + 1);
                          onChanged();
                        }}
                      />
                    )}

                    {/* Historial de abonos */}
                    {order.payments.length > 0 && (
                      <div className="border border-op-border rounded-2xl overflow-hidden mt-2">
                        {order.payments.map((p) => (
                          <div
                            key={p.id}
                            className="flex items-center gap-2 px-3 py-2 border-b border-op-border last:border-b-0"
                          >
                            <div className="flex-1 min-w-0">
                              <div className="text-sm font-medium tabular-nums">
                                {formatMoney(p.amountCents, {
                                  currency,
                                  locale,
                                  fractionDigits: "auto",
                                })}
                              </div>
                              <div className="text-[11px] text-op-muted mt-0.5 truncate">
                                {[
                                  formatDate(p.paidAt, { locale }),
                                  p.supplierCreditNote
                                    ? t("paymentCreditNote", { number: p.supplierCreditNote.number })
                                    : (p.accountName ?? p.method),
                                  p.createdBy?.name ?? null,
                                ]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </div>
                              {p.note && (
                                <div className="text-[11px] text-op-muted mt-0.5 truncate">
                                  {p.note}
                                </div>
                              )}
                            </div>
                            {p.supplierCreditNote ? (
                              <a
                                href={`/operator/compras/notas-credito?nota=${encodeURIComponent(p.supplierCreditNote.id)}`}
                                className="min-h-[36px] px-2 inline-flex items-center rounded-full text-[11px] font-medium text-op-muted hover:text-ink shrink-0"
                              >
                                {t("paymentCreditNoteOpen")}
                              </a>
                            ) : (
                              <button
                                type="button"
                                onClick={() => void deletePayment(p.id)}
                                disabled={busy}
                                className="min-h-[36px] px-2 rounded-full text-[11px] font-medium text-danger hover:bg-danger/10 shrink-0 disabled:opacity-40"
                              >
                                {t("deletePayment")}
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}

                    {balance > 0 &&
                      (payOpen ? (
                        <div className="border border-op-border rounded-2xl p-3 mt-2">
                          <PaymentForm
                            orderId={order.id}
                            totalCents={cxpTotal}
                            paidCents={order.paidCents}
                            currency={currency}
                            onDone={() => {
                              setPayOpen(false);
                              setReloadKey((k) => k + 1);
                              onChanged();
                            }}
                          />
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            setErr(null);
                            setOkMsg(null);
                            setPayOpen(true);
                          }}
                          className="mp-btn mp-btn--secondary mp-btn--block mt-2"
                        >
                          {t("registerPayment")}
                        </button>
                      ))}
                  </div>
                );
              })()}

            {/* Documento soporte DIAN: compra recibida a un proveedor no
                obligado a facturar (Res. 000167/2021). */}
            {order.status === "received" && (
              <div className="mt-4">
                <SupportDocumentPanel
                  key={reloadKey}
                  sourceType="purchase_order"
                  sourceId={order.id}
                  currency={currency}
                />
              </div>
            )}

            {err && <div className="text-xs text-danger mt-3">{err}</div>}
            {okMsg && <div className="text-xs text-ok mt-3">{okMsg}</div>}

            {/* Recibir mercancía — cualquier estado receivable (D3): se
                puede recibir directo desde borrador. */}
            {(order.status === "draft" ||
              order.status === "sent" ||
              order.status === "partially_received") && (
              <button
                type="button"
                onClick={() => {
                  setErr(null);
                  setOkMsg(null);
                  setReceiveOpen(true);
                }}
                disabled={busy}
                className="mp-btn mp-btn--primary mp-btn--block mt-4"
              >
                {t("receiveGoods")}
              </button>
            )}

            {/* Envío al proveedor (D6): WhatsApp + imprimir; ambos marcan
                `sent` si aún es borrador. */}
            {(order.status === "draft" || order.status === "sent") && (
              <>
                <div className="grid grid-cols-2 gap-2 mt-3">
                  {order.supplier.phone ? (
                    <a
                      href={waLink(order.supplier.phone, buildWaText(order))}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={markSentIfDraft}
                      className="min-h-[44px] px-3 rounded-full bg-[#25D366]/10 text-[#128C7E] text-sm font-medium flex items-center justify-center"
                    >
                      {t("sendWhatsApp")}
                    </a>
                  ) : (
                    <button
                      type="button"
                      disabled
                      className="min-h-[44px] px-3 rounded-full bg-[#25D366]/10 text-[#128C7E] text-sm font-medium opacity-40"
                    >
                      {t("sendWhatsApp")}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={printOrder}
                    className="mp-btn mp-btn--secondary mp-btn--block"
                  >
                    {t("printOrder")}
                  </button>
                </div>
                {!order.supplier.phone && (
                  <div className="text-[10px] text-op-muted mt-1">
                    {t("waNoPhoneHint")}
                  </div>
                )}
                <div className="flex items-center justify-end gap-3 mt-4">
                  <button
                    type="button"
                    onClick={cancelOrder}
                    disabled={busy}
                    className="min-h-[44px] px-4 rounded-full text-sm font-medium text-danger hover:bg-danger/10 disabled:opacity-40"
                  >
                    {t("cancelOrder")}
                  </button>
                  {order.status === "draft" && (
                    <button
                      type="button"
                      onClick={markSent}
                      disabled={busy}
                      className="mp-btn mp-btn--secondary"
                    >
                      {busy ? t("saving") : t("markSent")}
                    </button>
                  )}
                </div>
              </>
            )}

            {receiveOpen && (
              <ReceiveSheet
                order={order}
                currency={currency}
                onClose={() => setReceiveOpen(false)}
                onDone={(updated, complete) => {
                  setReceiveOpen(false);
                  // El POST devuelve la orden SIN includes — merge y refetch
                  // (los movements/acumulados frescos vienen del reload).
                  setOrder((prev) =>
                    prev ? { ...prev, ...updated } : prev,
                  );
                  setReloadKey((k) => k + 1);
                  setOkMsg(
                    complete ? t("receiveComplete") : t("receivePartial"),
                  );
                  onChanged();
                }}
              />
            )}
          </>
        )}
        </div>
      </div>
    </div>
  );
}

/* ───────────────────── Recepción de mercancía (sheet) ──────────────── */

type ReceiveLine = {
  itemId: string;
  include: boolean;
  qty: string;
  unit: string;
  cost: string;
  /** true cuando el operador tocó el costo — deja de precargarse. */
  costDirty: boolean;
  /** Descuento de la factura en esta línea (además del de la orden). */
  discRaw: string;
  discIsPct: boolean;
  /**
   * Impuesto según la factura (solo en una línea sin nada recibido). Sin
   * tocar (`taxDirty` false) es el de la orden y su consumo se reparte por
   * cantidad; tocado, se manda y el servidor lo fija en la línea.
   */
  tax: LineTaxChoice;
  incRaw: string;
  incIsPct: boolean;
  taxDirty: boolean;
};

/** Centavos → texto del control de consumo en valor ("1234.5"). */
function centsToIncRaw(cents: number): string {
  return cents > 0 ? String(cents / 100) : "";
}

/**
 * Lo que se registra en la recepción: costo digitado (sin impuestos) menos
 * el descuento de la línea y la parte del descuento del total, con el mismo
 * cálculo de la orden de compra (#393). Devuelve null en la fila inválida.
 * Con el impuesto de la factura tocado en una línea sin recibir, también su
 * tarifa de IVA y el consumo de ESTA entrega (el % va sobre el neto ya
 * descontado).
 */
function resolveReception(
  lines: ReceiveLine[],
  itemsById: Map<string, OrderItem>,
  orderDiscRaw: string,
  orderDiscIsPct: boolean,
) {
  const rows = lines.flatMap((l) => {
    const it = l.include ? itemsById.get(l.itemId) : undefined;
    if (!it) return [];
    const qtyBase = toBaseQty(Number(l.qty.replace(",", ".")), it.ingredient.measureKind, l.unit);
    const pesos = Number(l.cost.replace(",", "."));
    const listCents = l.cost.trim() !== "" && isFinite(pesos) && pesos >= 0 ? pesosToCents(pesos) : null;
    return [{ line: l, qtyBase, listCents }];
  });
  const valid = rows.filter(
    (r): r is { line: ReceiveLine; qtyBase: number; listCents: number } => r.qtyBase != null && r.listCents != null,
  );
  const persisted = persistedOrderDiscounts(
    valid.map((r) => ({ listCents: r.listCents, discRaw: r.line.discRaw, discIsPct: r.line.discIsPct })),
    orderDiscRaw,
    orderDiscIsPct,
  );
  const applied = resolveOrderDiscounts(
    valid.map((r, i) => ({ listCents: r.listCents, discount: persisted.lines[i]! })),
    persisted.order,
  );
  return {
    invalid: valid.length !== rows.length,
    lines: valid.map((r, i) => {
      const costCents = applied.lines[i]!.netCents;
      const it = itemsById.get(r.line.itemId);
      const taxChanged = r.line.taxDirty && it != null && lineTaxEditable(it);
      return {
        itemId: r.line.itemId,
        qtyBase: r.qtyBase,
        costCents,
        ...(taxChanged
          ? {
              taxPct: r.line.tax.ivaPct,
              incCents: r.line.tax.inc ? lineIncCents(costCents, parseDiscountInput(r.line.incRaw, r.line.incIsPct)) : 0,
            }
          : {}),
      };
    }),
    subtotalCents: applied.subtotalCents,
    discountCents: applied.discountCents,
  };
}

/** Consumo que le toca a una entrega con el impuesto de la orden (reparto por cantidad). */
function receptionIncDefault(it: OrderItem, qtyBase: number | null): number {
  if (qtyBase == null) return 0;
  return purchaseLineAmounts(it, it.receivedCostCents, it.receivedQtyBase + qtyBase).incCents
    - receivedPurchaseLineAmounts(it).incCents;
}

// Errores del POST /receive → clave i18n (fallback errSaveFailed).
const API_RECEIVE_ERROR_KEYS: Record<string, string> = {
  wrong_status: "errWrongStatus",
  line_invalid: "errLineInvalid",
  nothing_to_receive: "errNothingToReceive",
  retention_exceeds_base: "errRetentionExceedsBase",
  retention_exceeds_total: "errRetentionExceedsTotal",
  line_tax_locked: "errLineTaxLocked",
};

function ReceiveSheet({
  order,
  currency,
  onClose,
  onDone,
}: {
  order: OrderDetail;
  currency: string;
  onClose: () => void;
  onDone: (updated: Partial<OrderDetail>, complete: boolean) => void;
}) {
  const t = useTranslations("opErp");
  const tCredit = useTranslations("opSupplierCredit");
  const locale = useLocale() as Locale;
  // Saldo a favor del proveedor (notas crédito): se aplica al recibir, marcado por defecto.
  const supplierCredit = useSupplierCredit(order.supplier.id);
  const [applyCredit, setApplyCredit] = useState(true);

  // Solo líneas con pendiente (pedido − recibido); las completas se saltan.
  const pending = useMemo(
    () =>
      order.items.filter((it) => it.qtyOrderedBase - it.receivedQtyBase > 0),
    [order.items],
  );
  const itemsById = useMemo(
    () => new Map(pending.map((it) => [it.id, it])),
    [pending],
  );

  /** Costo esperado proporcional a la cantidad recibida, en pesos (input). */
  function proportionalCost(it: OrderItem, qtyBase: number | null): string {
    if (qtyBase == null) return "";
    return String(expectedReceiptCostCents(it, qtyBase) / 100);
  }

  const [lines, setLines] = useState<ReceiveLine[]>(() =>
    pending.map((it) => {
      const remaining = it.qtyOrderedBase - it.receivedQtyBase;
      const { qty, unit } = baseToInputQty(
        remaining,
        it.ingredient.measureKind,
      );
      return {
        itemId: it.id,
        include: true,
        qty,
        unit,
        cost: proportionalCost(it, remaining),
        costDirty: false,
        discRaw: "",
        discIsPct: true,
        tax: { ivaPct: it.taxPct, inc: it.expectedIncCents > 0 },
        incRaw: "",
        incIsPct: false,
        taxDirty: false,
      };
    }),
  );
  const [orderDiscRaw, setOrderDiscRaw] = useState("");
  const [orderDiscIsPct, setOrderDiscIsPct] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const country = usePurchaseCountry();
  const taxRates = useMemo(() => purchaseTaxRates(country), [country]);
  const taxCtx = usePurchaseTaxContext();
  const lineTaxText = useLineTaxText();
  const retentionRows = useRetentionRows();

  // Lo que se va a registrar y su efecto en la cuenta por pagar: la misma
  // cuenta que hace el servidor (IVA documental proporcional al neto real,
  // consumo y retenciones según lo recibido; el impuesto que cambió la
  // factura, con el mismo `receptionLineTax`).
  const reception = useMemo(
    () => resolveReception(lines, itemsById, orderDiscRaw, orderDiscIsPct),
    [lines, itemsById, orderDiscRaw, orderDiscIsPct],
  );
  const receptionTotals = useMemo(() => {
    const received = new Map(reception.lines.map((r) => [r.itemId, r]));
    const before = purchaseOrderTotals(order, "received");
    const items = order.items.map((it) => {
      const r = received.get(it.id);
      if (!r) return it;
      const tax = "taxPct" in r ? receptionLineTax(it, r, r.qtyBase, r.costCents) : null;
      const taxed = tax?.changed
        ? { ...it, taxPct: tax.taxPct, expectedTaxCents: tax.expectedTaxCents, expectedIncCents: tax.expectedIncCents }
        : it;
      return { ...taxed, receivedQtyBase: it.receivedQtyBase + r.qtyBase, receivedCostCents: it.receivedCostCents + r.costCents };
    });
    const incDelta = items.reduce((sum, it, i) => sum + it.expectedIncCents - order.items[i]!.expectedIncCents, 0);
    const after = purchaseOrderTotals({ ...order, incCents: (order.incCents ?? 0) + incDelta, items }, "received");
    return {
      netCents: after.subtotalCents - before.subtotalCents,
      taxCents: after.taxCents - before.taxCents,
      incCents: after.incCents - before.incCents,
      // Las de una factura importada como borrador, según el avance.
      retentionsCents: after.retentionsCents - before.retentionsCents,
      // Ajuste al peso de esa factura: también según el avance.
      roundingCents: after.roundingCents - before.roundingCents,
    };
  }, [reception, order]);
  // Retenciones de la factura de ESTA entrega, sobre lo que llega en ella.
  const receptionDoc = {
    baseCents: receptionTotals.netCents,
    ivaCents: receptionTotals.taxCents,
    incCents: receptionTotals.incCents,
  };
  // Una compra cargada desde la factura del proveedor ya trae SUS retenciones
  // (siguen el avance: `receptionTotals.retentionsCents`). Sugerirlas otra
  // vez al recibir las restaba dos veces de la cuenta por pagar y del asiento:
  // se arranca sin sugeridas y el operador agrega una solo si esta entrega
  // trae otra factura.
  const invoiceRetentionCents = (order.retefuenteCents ?? 0) + (order.reteIvaCents ?? 0)
    + (order.reteIcaCents ?? 0) - (order.receptionRetentionCents ?? 0);
  const retentions = useInvoiceRetentions(taxCtx, receptionDoc, { suggest: invoiceRetentionCents <= 0 });
  const retainedNow = retentionTotalCents(retentions.totals);

  function updateLine(itemId: string, changes: Partial<ReceiveLine>) {
    setLines((prev) =>
      prev.map((l) => {
        if (l.itemId !== itemId) return l;
        const next = { ...l, ...changes };
        // Mientras el operador no toque el costo, se re-deriva proporcional
        // a la cantidad digitada (costo esperado de ESA cantidad).
        if (!next.costDirty && changes.cost === undefined) {
          const it = itemsById.get(itemId);
          if (it) {
            const qtyBase = toBaseQty(
              Number(next.qty.replace(",", ".")),
              it.ingredient.measureKind,
              next.unit,
            );
            next.cost = proportionalCost(it, qtyBase);
          }
        }
        return next;
      }),
    );
  }

  const anyIncluded = lines.some((l) => l.include);

  // Cambio del «Impuesto» de una línea en la factura. La primera vez que se
  // toca, arranca de lo que se ve (el consumo que le tocaba a la entrega);
  // elegir consumo en una línea que no lo traía propone el 8 %.
  function changeReceiveTax(
    l: ReceiveLine,
    shown: { incRaw: string; incIsPct: boolean },
    next: { choice?: LineTaxChoice; incRaw?: string; incIsPct?: boolean },
  ) {
    const tax = next.choice ?? l.tax;
    let incRaw = next.incRaw ?? shown.incRaw;
    let incIsPct = next.incIsPct ?? shown.incIsPct;
    if (next.choice?.inc && !l.tax.inc && incRaw.trim() === "") {
      incRaw = String(DEFAULT_INC_PCT);
      incIsPct = true;
    }
    updateLine(l.itemId, { tax, incRaw, incIsPct, taxDirty: true });
  }

  async function submit() {
    setErr(null);
    // Neto de cada línea, ya con los descuentos de la factura: es lo que
    // entra al inventario, a la cuenta por pagar y al precio del proveedor.
    if (reception.invalid) {
      setErr(t("errLineInvalid"));
      return;
    }
    if (retentions.error) return;
    const payload = reception.lines;
    if (payload.length === 0) return;
    setBusy(true);
    const r = await fetch(
      `/api/operator/purchase-orders/${order.id}/receive`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ lines: payload, ...retentions.totals, retentionLines: retentions.retentionLines }),
      },
    );
    setBusy(false);
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      const key = API_RECEIVE_ERROR_KEYS[j.error as string];
      setErr(key ? t(key) : t("errSaveFailed"));
      return;
    }
    const j = await r.json();
    if (applyCredit && supplierCredit && supplierCredit > 0) {
      await applySupplierCredit({ kind: "purchase", id: order.id });
    }
    onDone(j.order as Partial<OrderDetail>, Boolean(j.complete));
  }

  return (
    <div
      // Sin cierre al tocar afuera: es un formulario, y un clic perdido borraba lo digitado.
      className="fixed inset-0 z-50 bg-ink/40 flex items-end md:items-center justify-center p-0 md:p-6"
    >
      <div
        className="flex flex-col overflow-hidden w-full md:max-w-xl bg-op-surface rounded-t-3xl md:rounded-3xl border border-op-border max-h-[92dvh]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={scrollDialogStickyHeaderOp}>
          <h2 className="font-display text-2xl">{t("receiveGoods")}</h2>
          <button
            type="button"
            onClick={onClose}
            className="text-op-muted text-sm shrink-0 min-h-[44px] min-w-[44px] -mt-2 -mr-2"
            aria-label={t("cancel")}
          >
            {"✕"}
          </button>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain pt-4 px-5 pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))] md:pb-5">
        <p className="text-[11px] text-op-muted mb-4">{t("receiveHint")}</p>

        {pending.length === 0 ? (
          <div className="text-xs text-danger">{t("errNothingToReceive")}</div>
        ) : (
          <div className="border border-op-border rounded-2xl overflow-hidden">
            {lines.map((l) => {
              const it = itemsById.get(l.itemId);
              if (!it) return null;
              const kind = it.ingredient.measureKind;
              const remaining = it.qtyOrderedBase - it.receivedQtyBase;
              return (
                <div
                  key={l.itemId}
                  className="px-3 py-2.5 border-b border-op-border last:border-b-0"
                >
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={l.include}
                      onChange={(e) =>
                        updateLine(l.itemId, { include: e.target.checked })
                      }
                      className="h-4 w-4 accent-ink shrink-0"
                    />
                    <span className="flex-1 min-w-0">
                      <span className="block text-sm font-medium truncate">
                        {it.ingredient.name}
                      </span>
                      <span className="block text-[11px] text-op-muted mt-0.5 truncate">
                        {`${t("pendingLabel")}: ${formatBaseQty(
                          remaining,
                          kind,
                          locale,
                        )}`}
                      </span>
                    </span>
                  </label>
                  {l.include && (
                    <div className="grid grid-cols-2 gap-2 mt-2">
                      <Field label={t("fieldQty")} required>
                        <div className="flex gap-2">
                          <input
                            type="text"
                            inputMode="decimal"
                            value={l.qty}
                            onChange={(e) =>
                              updateLine(l.itemId, { qty: sanitizeDecimalInput(e.target.value) })
                            }
                            className={inputCls + " flex-1 min-w-0"}
                          />
                          <select
                            value={l.unit}
                            onChange={(e) =>
                              updateLine(l.itemId, { unit: e.target.value })
                            }
                            disabled={DISPLAY_UNITS[kind].length < 2}
                            className="min-h-[44px] w-16 px-2 rounded-lg border border-op-border bg-op-bg text-sm disabled:opacity-40"
                          >
                            {DISPLAY_UNITS[kind].map((u) => (
                              <option key={u.symbol} value={u.symbol}>
                                {u.symbol}
                              </option>
                            ))}
                          </select>
                        </div>
                      </Field>
                      <Field label={`${t("fieldRealCost")} (${currency})`} required hint={t("receiveCostHint")}>
                        <MoneyInput
                          value={l.cost}
                          fractionDigits={2}
                          onChange={(d) =>
                            updateLine(l.itemId, {
                              cost: d,
                              costDirty: true,
                            })
                          }
                          className={inputCls}
                        />
                      </Field>
                      <div className="col-span-2">
                        <DiscountControl
                          id={`receive-discount-${l.itemId}`}
                          label={t("invDiscLineLabel")}
                          raw={l.discRaw}
                          isPct={l.discIsPct}
                          currency={currency}
                          onChange={(discRaw, discIsPct) => updateLine(l.itemId, { discRaw, discIsPct })}
                        />
                        {/* El costo precargado ya trae el descuento de la
                            orden: aquí solo va uno adicional de la factura. */}
                        {it.listCostCents != null && it.listCostCents > it.expectedCostCents && (
                          <p className="mt-1 text-[10px] text-op-muted">{t("receiveDiscIncluded")}</p>
                        )}
                      </div>
                      <div className="col-span-2">
                        {(() => {
                          const qtyBase = toBaseQty(Number(l.qty.replace(",", ".")), kind, l.unit);
                          const defaultInc = receptionIncDefault(it, qtyBase);
                          if (!lineTaxEditable(it)) {
                            // Ya llegó una parte: el impuesto quedó con la primera entrega.
                            const text = lineTaxText(it.taxPct, defaultInc, currency);
                            return (
                              <p className="text-[11px] text-op-muted">
                                {[text || t("poTaxNone"), t("poTaxLocked")].join(" · ")}
                              </p>
                            );
                          }
                          const shown = l.taxDirty
                            ? { incRaw: l.incRaw, incIsPct: l.incIsPct }
                            : { incRaw: centsToIncRaw(defaultInc), incIsPct: false };
                          const sent = reception.lines.find((x) => x.itemId === l.itemId);
                          const incCents = sent && "incCents" in sent ? (sent.incCents ?? 0) : defaultInc;
                          return (
                            <LineTaxFields
                              id={`receive-${l.itemId}`}
                              choice={l.tax}
                              rates={taxRates}
                              incRaw={shown.incRaw}
                              incIsPct={shown.incIsPct}
                              incCents={incCents}
                              currency={currency}
                              onChange={(next) => changeReceiveTax(l, shown, next)}
                            />
                          );
                        })()}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
            {/* Pie de la factura de esta entrega: descuento del total
                (prorrateado como en la orden) y lo que queda por pagar. */}
            {anyIncluded && (
              <>
                <DiscountControl
                  id="receive-order-discount"
                  label={t("orderDiscountLabel")}
                  raw={orderDiscRaw}
                  isPct={orderDiscIsPct}
                  currency={currency}
                  onChange={(raw, isPct) => {
                    setOrderDiscRaw(raw);
                    setOrderDiscIsPct(isPct);
                  }}
                  className="px-3 py-2 border-t border-op-border"
                />
                {/* Impuestos y retenciones de la factura de esta entrega. */}
                <div className="px-3 py-3 border-t border-op-border space-y-2">
                  <div className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted">
                    {t("poTaxSectionTitle")}
                  </div>
                  {invoiceRetentionCents > 0 && (
                    <p role="note" className="text-[11px] text-op-muted">
                      {t("poRetFromInvoice", {
                        amount: formatMoney(receptionTotals.retentionsCents, { currency, locale, fractionDigits: "auto" }),
                      })}
                    </p>
                  )}
                  <InvoiceRetentionsEditor
                    state={retentions}
                    ctx={taxCtx}
                    doc={receptionDoc}
                    currency={currency}
                    hint={t("poRetPerReceptionHint")}
                  />
                </div>
                <div className="border-t border-op-border" data-testid="receive-breakdown">
                  <TaxBreakdown
                    lines={[{ costCents: receptionTotals.netCents, taxPct: 0, taxCents: receptionTotals.taxCents }]}
                    currency={currency}
                    totalLabel={t("invTaxGrandTotal")}
                    alwaysBreakdown
                    discountCents={reception.discountCents}
                    listSubtotalCents={reception.subtotalCents}
                    incCents={receptionTotals.incCents}
                    retainedCents={receptionTotals.retentionsCents + retainedNow}
                    roundingCents={receptionTotals.roundingCents}
                    retentionRows={receptionTotals.retentionsCents === 0 ? retentionRows(retentions.totals) : undefined}
                  />
                </div>
              </>
            )}
          </div>
        )}

        {supplierCredit != null && supplierCredit > 0 && (
          <label className="mt-3 flex items-start gap-2 rounded-2xl border border-[#2F6B4F]/30 bg-[#2F6B4F]/8 p-3 text-sm">
            <input
              type="checkbox"
              checked={applyCredit}
              onChange={(e) => setApplyCredit(e.target.checked)}
              className="mt-0.5 h-5 w-5 shrink-0"
            />
            <span>
              {tCredit("receiveApplyCredit", { amount: formatMoney(supplierCredit, { currency, locale, fractionDigits: "auto" }) })}
              <span className="block text-[11px] text-op-muted">{tCredit("receiveApplyCreditHint")}</span>
            </span>
          </label>
        )}

        {err && <div className="text-xs text-danger mt-3">{err}</div>}

        <div className="flex items-center justify-end gap-3 mt-4">
          <button
            type="button"
            onClick={onClose}
            className="mp-btn mp-btn--secondary"
          >
            {t("cancel")}
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={busy || !anyIncluded || pending.length === 0 || retentions.error != null}
            className="mp-btn mp-btn--primary"
          >
            {busy ? t("receiving") : t("receiveSubmit")}
          </button>
        </div>
        </div>
      </div>
    </div>
  );
}

// Errores del POST /payments → clave i18n (fallback errSaveFailed).
const API_PAYMENT_ERROR_KEYS: Record<string, string> = {
  exceeds_balance: "errExceedsBalance",
  wrong_status: "errWrongStatus",
  invalid: "errLineInvalid",
  not_found: "errLoadFailed",
  account_invalid: "errAccountInvalid",
};

/** Resultado del POST/DELETE de abonos (saldos frescos del server). */
type PaymentResult = {
  totalCents: number;
  paidCents: number;
  outstandingCents: number;
};

/**
 * Formulario de un abono: monto (prellenado con el saldo, editable),
 * fecha, cuenta de donde sale la plata (caja, banco, pasarela) y nota.
 * Botón "Registrar pago" + atajo "Pagar saldo" (abono por el saldo
 * completo). Reutilizado por el sheet de la CxP y por el detalle de la OC.
 */
function PaymentForm({
  orderId,
  totalCents,
  paidCents,
  currency,
  onDone,
}: {
  orderId: string;
  totalCents: number;
  paidCents: number;
  currency: string;
  onDone: (r: PaymentResult) => void;
}) {
  const t = useTranslations("opErp");
  const locale = useLocale() as Locale;
  const outstanding = Math.max(0, totalCents - paidCents);

  const [amount, setAmount] = useState(() => centsToPesosInput(outstanding));
  const [paidAt, setPaidAt] = useState(todayDateInput);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // Cuentas de dinero de donde puede salir el pago. null = cargando;
  // [] = la carga falló o el plan no tiene ninguna (no se puede pagar).
  const [accounts, setAccounts] = useState<PaymentAccountRef[] | null>(null);
  const [accountCode, setAccountCode] = useState("");

  useEffect(() => {
    let alive = true;
    fetch("/api/operator/purchase-orders/payment-accounts")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("load"))))
      .then((j) => {
        if (!alive) return;
        const rows = (j as { accounts: PaymentAccountRef[] }).accounts;
        setAccounts(rows);
        // Default: la primera cuenta (caja general), sin pisar una elección previa.
        setAccountCode((prev) => prev || (rows[0]?.code ?? ""));
      })
      .catch(() => {
        if (alive) setAccounts([]);
      });
    return () => {
      alive = false;
    };
  }, []);

  const accountsReady = (accounts?.length ?? 0) > 0;
  const accountsError =
    accounts !== null && accounts.length === 0
      ? t("paymentAccountsLoadFailed")
      : null;

  async function post(amountCents: number) {
    if (busy) return;
    if (!Number.isInteger(amountCents) || amountCents < 1) {
      setErr(t("errLineInvalid"));
      return;
    }
    if (!accountCode) {
      setErr(t("errAccountInvalid"));
      return;
    }
    if (amountCents > outstanding) {
      setErr(t("errExceedsBalance"));
      return;
    }
    setErr(null);
    setBusy(true);
    const r = await fetch(
      `/api/operator/purchase-orders/${orderId}/payments`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          amountCents,
          paidAt: paidAt ? dateInputToIso(paidAt) : null,
          accountCode,
          note: note.trim() || null,
        }),
      },
    );
    setBusy(false);
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      const key = API_PAYMENT_ERROR_KEYS[(j as { error?: string }).error ?? ""];
      setErr(t(key ?? "errSaveFailed"));
      return;
    }
    const j = (await r.json()) as PaymentResult;
    onDone(j);
  }

  function submit() {
    const cents = pesosInputToCents(amount);
    if (cents === null) {
      setErr(t("errLineInvalid"));
      return;
    }
    void post(cents);
  }

  function payFull() {
    void post(outstanding);
  }

  return (
    <>
      <div className="rounded-2xl border border-op-border overflow-hidden mb-4">
        <div className="flex items-center justify-between px-3 py-1.5 border-b border-op-border">
          <span className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted">
            {t("cxpTotalLabel")}
          </span>
          <span className="text-sm tabular-nums">
            {formatMoney(totalCents, { currency, locale, fractionDigits: "auto" })}
          </span>
        </div>
        <div className="flex items-center justify-between px-3 py-1.5 border-b border-op-border">
          <span className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted">
            {t("cxpPaidLabel")}
          </span>
          <span className="text-sm tabular-nums">
            {formatMoney(paidCents, { currency, locale, fractionDigits: "auto" })}
          </span>
        </div>
        <div className="flex items-center justify-between px-3 py-1.5">
          <span className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted">
            {t("cxpBalanceLabel")}
          </span>
          <span className="text-sm font-medium tabular-nums">
            {formatMoney(outstanding, { currency, locale, fractionDigits: "auto" })}
          </span>
        </div>
      </div>

      <div className="space-y-3">
        <Field label={t("fieldPaymentAmount")}>
          <MoneyInput
            value={amount}
            onChange={setAmount}
            fractionDigits={2}
            className={inputCls}
          />
        </Field>
        <Field label={t("fieldPaymentDate")}>
          <input
            type="date"
            value={paidAt}
            onChange={(e) => setPaidAt(e.target.value)}
            className={inputCls}
          />
        </Field>
        <Field label={t("fieldPayFromAccount")} hint={t("payFromAccountHint")}>
          <select
            value={accountCode}
            onChange={(e) => setAccountCode(e.target.value)}
            disabled={!accountsReady}
            className="w-full min-h-[44px] px-3 rounded-lg border border-op-border bg-op-bg text-sm"
          >
            {(accounts ?? []).map((a) => (
              <option key={a.code} value={a.code}>
                {`${a.code} · ${a.name}`}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t("fieldPaymentNote")} hint={t("paymentNoteHint")}>
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={300}
            rows={2}
            className="w-full px-3 py-2 rounded-lg border border-op-border bg-op-bg text-sm focus:outline-none focus:border-op-text/40"
          />
        </Field>
      </div>

      {(err ?? accountsError) && (
        <div className="text-xs text-danger mt-3">{err ?? accountsError}</div>
      )}

      <div className="flex items-center justify-end gap-3 mt-4">
        <button
          type="button"
          onClick={payFull}
          disabled={busy || outstanding < 1 || !accountsReady}
          className="mp-btn mp-btn--secondary"
        >
          {t("payFull")}
        </button>
        <button
          type="button"
          onClick={submit}
          disabled={busy || !accountsReady}
          className="mp-btn mp-btn--primary"
        >
          {busy ? t("saving") : t("registerPayment")}
        </button>
      </div>
    </>
  );
}

/** Sheet "Registrar pago" desde la CxP: cabecera + PaymentForm. */
function RegisterPaymentSheet({
  order,
  currency,
  onClose,
  onDone,
}: {
  order: PayableRef;
  currency: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useTranslations("opErp");

  return (
    <div
      // Sin cierre al tocar afuera: es un formulario, y un clic perdido borraba lo digitado.
      className="fixed inset-0 z-50 bg-ink/40 flex items-end md:items-center justify-center p-0 md:p-6"
    >
      <div
        className="flex flex-col overflow-hidden w-full md:max-w-md bg-op-surface rounded-t-3xl md:rounded-3xl border border-op-border max-h-[92dvh]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={scrollDialogStickyHeaderOp}>
          <h2 className="font-display text-2xl">{t("registerPaymentTitle")}</h2>
          <button
            type="button"
            onClick={onClose}
            className="text-op-muted text-sm shrink-0 min-h-[44px] min-w-[44px] -mt-2 -mr-2"
            aria-label={t("cancel")}
          >
            {"✕"}
          </button>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain pt-4 px-5 pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))] md:pb-5">
        <div className="text-[11px] text-op-muted mb-4 truncate">
          {[
            t("poNumber", { number: padNumber(order.number) }),
            order.supplier.name,
          ].join(" · ")}
        </div>

        <PaymentForm
          orderId={order.id}
          totalCents={order.receivedTotalCents}
          paidCents={order.paidCents}
          currency={currency}
          onDone={onDone}
        />
        </div>
      </div>
    </div>
  );
}

/** Nº de factura + vencimiento (PATCH update_invoice). */
function InvoiceSheet({
  order,
  currency,
  onClose,
  onSaved,
}: {
  order: PayableRef;
  currency: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useTranslations("opErp");
  const [invoiceNumber, setInvoiceNumber] = useState(
    order.supplierInvoiceNumber ?? "",
  );
  const [dueAt, setDueAt] = useState(
    isoToDateInput(
      order.invoiceDueAt == null ? null : String(order.invoiceDueAt),
    ),
  );
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Ese número ya es otra factura registrada del proveedor: aviso mientras
  // se digita y el 409 del servidor al guardar (que lo bloquea).
  const [conflict, setConflict] = useState<DuplicateConflict | null>(null);
  const earlyDuplicate = useDuplicateDocumentCheck({
    supplierId: order.supplier.id,
    number: invoiceNumber,
    excludePurchaseId: order.id,
  });
  const duplicate = conflict ?? (earlyDuplicate ? { code: "early" as const, existing: earlyDuplicate } : null);

  async function submit() {
    setErr(null);
    setConflict(null);
    setBusy(true);
    const r = await fetch(`/api/operator/purchase-orders/${order.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "update_invoice",
        supplierInvoiceNumber: invoiceNumber.trim() || null,
        invoiceDueAt: dueAt ? dateInputToIso(dueAt) : null,
      }),
    });
    setBusy(false);
    if (!r.ok) {
      const dup = parseDuplicateConflict(await r.json().catch(() => null));
      if (dup) setConflict(dup);
      else setErr(t("errSaveFailed"));
      return;
    }
    onSaved();
  }

  return (
    <div
      // Sin cierre al tocar afuera: es un formulario, y un clic perdido borraba lo digitado.
      className="fixed inset-0 z-50 bg-ink/40 flex items-end md:items-center justify-center p-0 md:p-6"
    >
      <div
        className="flex flex-col overflow-hidden w-full md:max-w-md bg-op-surface rounded-t-3xl md:rounded-3xl border border-op-border max-h-[92dvh]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={scrollDialogStickyHeaderOp}>
          <h2 className="font-display text-2xl">{t("editInvoiceTitle")}</h2>
          <button
            type="button"
            onClick={onClose}
            className="text-op-muted text-sm shrink-0 min-h-[44px] min-w-[44px] -mt-2 -mr-2"
            aria-label={t("cancel")}
          >
            {"✕"}
          </button>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain pt-4 px-5 pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))] md:pb-5">
        <div className="text-[11px] text-op-muted mb-4 truncate">
          {[
            t("poNumber", { number: padNumber(order.number) }),
            order.supplier.name,
          ].join(" · ")}
        </div>

        <div className="space-y-3">
          <Field label={t("fieldInvoiceNumber")}>
            <input
              type="text"
              value={invoiceNumber}
              onChange={(e) => setInvoiceNumber(e.target.value)}
              maxLength={80}
              className={inputCls}
            />
          </Field>
          <Field label={t("fieldInvoiceDueAt")}>
            <input
              type="date"
              value={dueAt}
              onChange={(e) => setDueAt(e.target.value)}
              className={inputCls}
            />
          </Field>
        </div>

        {err && <div className="text-xs text-danger mt-3">{err}</div>}
        {duplicate && (
          <div className="mt-3">
            <DuplicateDocumentAlert code={duplicate.code} existing={duplicate.existing} currency={currency} />
          </div>
        )}

        <div className="flex items-center justify-end gap-3 mt-4">
          <button
            type="button"
            onClick={onClose}
            className="mp-btn mp-btn--secondary"
          >
            {t("cancel")}
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={busy}
            className="mp-btn mp-btn--primary"
          >
            {busy ? t("saving") : t("save")}
          </button>
        </div>
        </div>
      </div>
    </div>
  );
}

