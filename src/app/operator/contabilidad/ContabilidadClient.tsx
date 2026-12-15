"use client";

import { displayOrderCode } from "@/lib/orderCode";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { MobileTableSort } from "@/components/table/MobileTableSort";
import { SortableTh } from "@/components/table/SortableTh";
import { useClientTableSort } from "@/hooks/useClientTableSort";
import {
  PNL_CATEGORY_SORT_COLUMNS,
  sortPnlCategoryRows,
  type PnlCategorySortColumn,
} from "@/lib/erp/accountingClientSort";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@/i18n/config";
import { formatDate, formatMoney, localeTag, numberFormatter } from "@/lib/format";
import {
  type ContabilidadTab,
  DEFAULT_CONTABILIDAD_TAB,
  parseContabilidadTab,
} from "@/lib/erp/contabilidadTabs";
import { ExpenseSheet, type ExpenseDto, type SupplierRef } from "./ExpenseSheet";
import { ExpensesTab, type ExpensesPayload } from "./ExpensesTab";
import { PlanCuentasTab } from "./PlanCuentasTab";
import { PresupuestoTab } from "./PresupuestoTab";
import { ActivosTab } from "./ActivosTab";
import { BancosTab } from "./BancosTab";
import { DiarioTab } from "./DiarioTab";
import { EstadosTab } from "./EstadosTab";
import { ImpuestosTab } from "./ImpuestosTab";

/* ───────────────────────────── Tipos ───────────────────────────────── */
// La lista de gastos (y su espejo del API) vive en ExpensesTab.tsx; el
// gasto y el proveedor, en ExpenseSheet.tsx, con el formulario.

// Espejo de GET /api/operator/accounting/pnl (B2 · D3). Los % vienen con
// 1 decimal; null = sin ventas en el mes (no inventar 0%).
type PnlDto = {
  /** Ingresos: sin impuesto ni propina, netos de descuentos, notas crédito y devoluciones. */
  salesCents: number;
  /** De dónde salen los ingresos (ver `SalesDetail` en erp/accounting). */
  salesDetail: {
    listCents: number;
    discountCents: number;
    includedTaxCents: number;
    creditNotesCents: number;
    refundsCents: number;
  } | null;
  tipsCents: number;
  /** Impuesto que las líneas libres suman encima (informativo, no es ingreso). */
  taxesCents: number;
  consumptionCents: number;
  wasteCents: number;
  /** Orden desc por monto (lo garantiza el server). */
  expensesByCategory: Array<{ category: string; amountCents: number; source?: "non_inventory_purchases" }>;
  purchasesReceivedCents: number;
  expensesCents: number;
  grossProfitCents: number;
  grossMarginPct: number | null;
  operatingProfitCents: number;
  operatingMarginPct: number | null;
  /**
   * C1 — costo laboral del mes: null = módulo staff apagado (el P&L se ve
   * exactamente como antes). Base salarial (Σ salarios de activos, fija) +
   * recargos festivo/dominical de los turnos. C2 — conteo de faltas (modo
   * estricto).
   */
  labor: {
    totalCents: number;
    baseSalaryCents: number;
    surchargeCents: number;
    salariedEmployees: number;
    missingSalaryEmployees: number;
    shifts: number;
    absentShifts: number;
  } | null;
  /** C1 — (CMV + mermas + laboral) / ingresos. null sin staff o sin ventas. */
  primeCostPct: number | null;
  /**
   * Ventas y CMV por categoría del menú (orden desc por salesCents, lo
   * garantiza el server). `category` puede ser "(sin categoría)" o "(otros)"
   * (costo no atribuible) — vienen como datos, no se i18n-izan. `cmvCents`
   * queda en 0 si no hay inventory+recipes activos o la categoría no consumió.
   * Vacío si no hay ventas en el mes.
   */
  categoryBreakdown: Array<{
    category: string;
    salesCents: number;
    cmvCents: number;
  }>;
};

// Espejo de TaxSummary de /api/operator/accounting/pnl (ERP A3).
type SalesTaxKind = "none" | "inc" | "iva";
type SalesTaxSliceDto = {
  kind: SalesTaxKind;
  pct: number;
  grossCents: number;
  taxCents: number;
  baseCents: number;
};
type SalesAdjustmentDto = { grossCents: number; baseCents: number; taxCents: number };
type NetSalesTaxSliceDto = {
  kind: SalesTaxKind;
  pct: number;
  grossTaxCents: number;
  creditNoteTaxCents: number;
  refundTaxCents: number;
  taxCents: number;
};
type TaxSummaryDto = {
  sales: SalesTaxSliceDto & {
    /** Tramos por tarifa: lo que cada factura congeló. Vacío = sin impuesto causado. */
    byRate: SalesTaxSliceDto[];
    /** Notas crédito aceptadas con fecha fiscal en el mes (restan). */
    creditNotes: SalesAdjustmentDto & { count: number };
    /** Reembolsos del mes sin nota crédito (restan). */
    refunds: SalesAdjustmentDto;
    /** Bruto − notas − devoluciones. */
    net: { baseCents: number; taxCents: number; byRate: NetSalesTaxSliceDto[] };
  };
  purchases: {
    ivaCents: number;
    incCents: number;
    retefuenteCents: number;
    reteIvaCents: number;
    reteIcaCents: number;
  };
};

// Espejo de GET /api/operator/accounting/books (B2 · D5).
type Book = "sales" | "purchases";

type SalesBookOrder = {
  id: string;
  shortCode: string;
  paidAt: string;
  orderType: "dineIn" | "pickup";
  subtotalCents: number;
  tipCents: number;
  taxCents: number;
  totalCents: number;
  table: { number: number; label: string | null } | null;
  /** Solo pagos aprobados. */
  payments: Array<{ method: string; amountCents: number }>;
  simpleInvoice: { invoiceNumber: number } | null;
};

/** Nota crédito aceptada del mes (montos positivos: restan de las ventas). */
type SalesBookCreditNote = {
  id: string;
  documentNumber: string;
  /** Fecha fiscal YYYY-MM-DD. */
  date: string;
  invoiceNumber: string;
  customerName: string | null;
  subtotalCents: number;
  taxCents: number;
  totalCents: number;
};

type SalesBookPayload = {
  book: "sales";
  orders: SalesBookOrder[];
  totals: {
    count: number;
    subtotalCents: number;
    tipCents: number;
    taxCents: number;
    totalCents: number;
    /** Desc por monto. */
    byMethod: Array<{ method: string; amountCents: number }>;
  };
  /** Opcional: respuestas cacheadas antes de las notas crédito no lo traen. */
  creditNotes?: SalesBookCreditNote[];
  creditNoteTotals?: { count: number; subtotalCents: number; taxCents: number; totalCents: number };
};

type PurchasesBookRow = {
  id: string;
  number: number;
  receivedAt: string;
  supplierName: string;
  supplierInvoiceNumber: string | null;
  invoiceDueAt: string | null;
  paidAt: string | null;
  receivedCents: number;
};

type PurchasesBookPayload = {
  book: "purchases";
  rows: PurchasesBookRow[];
  totals: { count: number; receivedCents: number; unpaidCents: number };
};

type BookPayload = SalesBookPayload | PurchasesBookPayload;

/* ─────────────────────────── Helpers ───────────────────────────────── */

/** "2026-07" del mes actual (hora local del dispositivo). */
function currentMonth(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/** "2026-07" ± n meses — aritmética UTC sobre el día 1 (sin DST). */
function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** "Julio de 2026" — label del selector de mes en el idioma del usuario. */
function monthLabel(month: string, locale: Locale): string {
  const [y, m] = month.split("-").map(Number);
  const label = new Intl.DateTimeFormat(localeTag(locale), {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(y, m - 1, 1)));
  return label.charAt(0).toUpperCase() + label.slice(1);
}

// PaymentMethod (prisma) → clave i18n del label (convención m* de
// opPayments/opOrders). Un método futuro sin clave cae al valor crudo:
// el libro nunca se rompe por un enum nuevo.
const PAY_METHOD_KEYS: Record<string, string> = {
  // Efectivo: el histórico (demo_cash) y el actual (cash) se rotulan igual.
  demo_cash: "mCash",
  cash: "mCash",
  demo_card: "mDemoCard",
  wompi_card: "mWompiCard",
  wompi_pse: "mWompiPse",
  wompi_nequi: "mWompiNequi",
  kushki_apple_pay: "mKushkiApplePay",
  kushki_google_pay: "mKushkiGooglePay",
  kushki_card_terminal: "mKushkiCardTerminal",
  kushki_card: "mKushkiCard",
  kushki_pse: "mKushkiPse",
  kushki_bre_b: "mKushkiBreB",
  external_terminal: "mExternalTerminal",
  reservation_deposit: "mReservationDeposit",
  voucher: "mVoucher",
  customer_credit: "mCustomerCredit",
};

/** % (ya en escala 0-100, 1 decimal) → "66,5 %" localizado; null → "—". */
function fmtPct(pct: number | null, locale: Locale): string {
  if (pct === null) return "—";
  return numberFormatter(localeTag(locale), {
    style: "percent",
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  }).format(pct / 100);
}

/** Verde/rojo según signo de la utilidad; 0 queda neutro. */
function profitCls(cents: number): string {
  return cents > 0 ? "text-ok" : cents < 0 ? "text-danger" : "";
}

// "Ahora" congelado al cargar el módulo — para el flag de factura vencida
// del libro de compras. Fuera del componente porque el render debe ser
// puro (regla react-hooks/purity); la precisión de horas no importa acá.
const NOW_MS = Date.now();

// La lista de pestañas vive en `@/lib/erp/contabilidadTabs` (la comparten el
// menú lateral y el hub de reportes, que enlazan con `?tab=`).
type Tab = ContabilidadTab;

/* ───────────────────────────── Shell ───────────────────────────────── */

export function ContabilidadClient({ currency }: { currency: string }) {
  const t = useTranslations("opErp");
  const locale = useLocale() as Locale;
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  // Pestaña en la URL (`?tab=`): el menú lateral y el hub de reportes abren
  // una pestaña directa y el menú marca la activa leyéndola de ahí. La URL
  // manda: si cambia por fuera (clic en otro ítem del menú estando ya en
  // esta página) la pestaña se sincroniza — ajuste de estado durante el
  // render, no en un efecto. Sin `?tab=` válido: Gastos.
  const urlTab = parseContabilidadTab(searchParams.get("tab")) ?? DEFAULT_CONTABILIDAD_TAB;
  const [tab, setTab] = useState<Tab>(urlTab);
  const [lastUrlTab, setLastUrlTab] = useState(urlTab);
  if (urlTab !== lastUrlTab) {
    setLastUrlTab(urlTab);
    setTab(urlTab);
  }
  function selectTab(next: Tab) {
    setTab(next);
    const params = new URLSearchParams(searchParams.toString());
    params.set("tab", next);
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  }
  // `?month=YYYY-MM`: el mes del selector compartido (Gastos, PYG, libros…)
  // viaja en la URL. Si cambia por fuera (atrás, un enlace), el selector lo
  // sigue — ajuste de estado durante el render, como la pestaña.
  const urlMonthRaw = searchParams.get("month");
  const urlMonth = urlMonthRaw && /^\d{4}-(0[1-9]|1[0-2])$/.test(urlMonthRaw) ? urlMonthRaw : null;
  const [month, setMonthState] = useState(() => urlMonth ?? currentMonth());
  const [lastUrlMonth, setLastUrlMonth] = useState(urlMonth);
  if (urlMonth !== lastUrlMonth) {
    setLastUrlMonth(urlMonth);
    if (urlMonth) setMonthState(urlMonth);
  }
  function setMonth(update: (m: string) => string) {
    const next = update(month);
    setMonthState(next);
    const params = new URLSearchParams(searchParams.toString());
    params.set("month", next);
    // Otro mes: la lista de gastos vuelve a su primera página y al mes.
    for (const k of ["desde", "hasta", "fechas", "page"]) params.delete(k);
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  }
  // `?expense=<id>`: los reportes (impuestos, cartera) abren un gasto
  // directo. Se pide por id —puede no estar en la página visible de la
  // lista— y el parámetro se limpia.
  const urlExpenseId = searchParams.get("expense");
  // Categorías y proveedores para el formulario y los filtros.
  const [categories, setCategories] = useState<string[]>([]);
  const [suppliers, setSuppliers] = useState<Array<SupplierRef & { active: boolean }>>([]);
  // Se incrementa para re-pedir la lista tras guardar/borrar: un gasto
  // editado puede salir del filtro, y una plantilla nueva cambia ambas listas.
  const [reloadSeq, setReloadSeq] = useState(0);
  // null = cerrado · "new" = crear · dto = editar (gasto o plantilla).
  const [open, setOpen] = useState<ExpenseDto | "new" | null>(null);
  // Cachés por mes de los otros tabs (patrón engCache de Recetas): viven
  // acá y no en el tab para sobrevivir al cambio de tab. La del P&L se
  // invalida al guardar/borrar gastos (los gastos mueven el resultado);
  // los libros no dependen de los gastos, así que su caché queda.
  const [pnlCache, setPnlCache] = useState<Record<string, PnlDto>>({});
  const [taxCache, setTaxCache] = useState<Record<string, TaxSummaryDto>>({});
  const [book, setBook] = useState<Book>("sales");
  const [booksCache, setBooksCache] = useState<Record<string, BookPayload>>(
    {},
  );

  useEffect(() => {
    if (!urlExpenseId) return;
    let cancelled = false;
    fetch(`/api/operator/expenses/${encodeURIComponent(urlExpenseId)}`)
      .then((r) => (r.ok ? (r.json() as Promise<{ expense: ExpenseDto }>) : null))
      .then((j) => {
        if (!cancelled && j?.expense) setOpen(j.expense);
      })
      .catch(() => undefined)
      .finally(() => {
        if (cancelled) return;
        const params = new URLSearchParams(window.location.search);
        params.delete("expense");
        router.replace(`${pathname}?${params.toString()}`, { scroll: false });
      });
    return () => {
      cancelled = true;
    };
  }, [urlExpenseId, router, pathname]);

  // Proveedores: el formulario elige entre los activos (y crea ahí mismo);
  // el filtro de la lista también ve los desactivados, que pueden tener
  // gastos. Lo abren los módulos de compras O de contabilidad.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch("/api/operator/suppliers");
        if (!r.ok) return;
        const j = (await r.json()) as {
          suppliers?: Array<SupplierRef & { active?: boolean }>;
        };
        if (!cancelled) {
          setSuppliers(
            (j.suppliers ?? []).map((s) => ({ id: s.id, name: s.name, taxId: s.taxId ?? null, active: s.active !== false })),
          );
        }
      } catch {
        /* opcional — sin proveedores el formulario sigue funcionando */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  function handleChanged() {
    setOpen(null);
    setReloadSeq((s) => s + 1);
    // Los gastos alimentan el P&L (línea "Gastos" y utilidad): tirar la
    // caché completa para que el tab lo re-derive al abrirse.
    setPnlCache({});
    setTaxCache({});
  }

  return (
    <div className="space-y-4">
      {/* Segmentos Gastos / P&L / Libros… — una sola fila que se desplaza
          de lado (en el celular no caben las diez pestañas). */}
      <TabStrip
        tabs={
          [
            ["expenses", t("tabExpenses")],
            ["pnl", t("tabPnl")],
            ["books", t("tabBooks")],
            ["chart", t("tabChart")],
            ["diario", t("tabDiario")],
            ["estados", t("tabEstados")],
            ["impuestos", t("tabImpuestos")],
            ["bancos", t("tabBancos")],
            ["activos", t("tabActivos")],
            ["presupuesto", t("tabPresupuesto")],
          ] as [Tab, string][]
        }
        active={tab}
        onSelect={selectTab}
      />

      {/* Selector de mes: ◀ Julio de 2026 ▶ — compartido por gastos/P&L/libros.
          El Plan de cuentas no es mensual, así que ahí se oculta. */}
      {tab !== "chart" && tab !== "bancos" && tab !== "activos" && tab !== "expenses" && (
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setMonth((m) => shiftMonth(m, -1))}
          aria-label={t("monthPrev")}
          className="mp-icobtn text-sm"
        >
          {"◀"}
        </button>
        <div className="text-sm font-medium">
          {monthLabel(month, locale)}
        </div>
        <button
          type="button"
          onClick={() => setMonth((m) => shiftMonth(m, 1))}
          aria-label={t("monthNext")}
          className="mp-icobtn text-sm"
        >
          {"▶"}
        </button>
      </div>
      )}

      {tab === "chart" ? (
        <PlanCuentasTab />
      ) : tab === "bancos" ? (
        <BancosTab currency={currency} />
      ) : tab === "activos" ? (
        <ActivosTab currency={currency} />
      ) : tab === "presupuesto" ? (
        <PresupuestoTab key={month} month={month} currency={currency} />
      ) : tab === "diario" ? (
        <DiarioTab key={month} month={month} currency={currency} />
      ) : tab === "estados" ? (
        <EstadosTab key={month} month={month} currency={currency} />
      ) : tab === "impuestos" ? (
        <ImpuestosTab key={month} month={month} currency={currency} />
      ) : tab === "pnl" ? (
        <PnlTab
          month={month}
          currency={currency}
          cache={pnlCache}
          setCache={setPnlCache}
          taxCache={taxCache}
          setTaxCache={setTaxCache}
        />
      ) : tab === "books" ? (
        <BooksTab
          month={month}
          currency={currency}
          book={book}
          setBook={setBook}
          cache={booksCache}
          setCache={setBooksCache}
        />
      ) : (
        // Gastos: su propio período (mes · fechas · todo) dentro de la barra
        // de filtros; el mes es el mismo del selector compartido.
        <ExpensesTab
          month={month}
          currency={currency}
          reloadSeq={reloadSeq}
          suppliers={suppliers}
          onOpen={setOpen}
          onNew={() => setOpen("new")}
          onLoaded={(p: ExpensesPayload) => setCategories(p.categories)}
        />
      )}

      {open !== null && (
        <ExpenseSheet
          expense={open === "new" ? null : open}
          currency={currency}
          suppliers={suppliers.filter((s) => s.active)}
          categories={categories}
          onClose={() => setOpen(null)}
          onChanged={handleChanged}
          onSupplierCreated={(s) =>
            setSuppliers((prev) =>
              [{ ...s, active: true }, ...prev.filter((p) => p.id !== s.id)].sort((a, b) =>
                a.name.localeCompare(b.name),
              ),
            )
          }
        />
      )}
    </div>
  );
}

/* ───────────────────────── Fila de pestañas ────────────────────────── */

/**
 * Tira de pestañas en UNA sola fila que se desplaza de lado sin barra
 * visible (en el celular no caben las diez). Al cambiar de pestaña se trae
 * la activa a la vista moviendo SOLO esta tira (`scrollTo` sobre el
 * contenedor; nunca `scrollIntoView`, que también arrastra el scroll
 * vertical del panel). El envoltorio `.mp-conta-tabs` pinta un degradado al
 * borde derecho mientras queden pestañas hacia ese lado: `data-end` se
 * actualiza al desplazar y al cambiar el ancho (ver workspace.css,
 * «Contabilidad (móvil)»). Se escribe directo en el DOM — es sólo
 * presentación y así no hay re-render por cada evento de scroll.
 */
function TabStrip<T extends string>({
  tabs,
  active,
  onSelect,
}: {
  tabs: ReadonlyArray<readonly [T, string]>;
  active: T;
  onSelect: (value: T) => void;
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const stripRef = useRef<HTMLDivElement | null>(null);
  // El primer posicionamiento es instantáneo (la pestaña que llega por la
  // URL debe verse ya al abrir); los siguientes, suaves.
  const firstScroll = useRef(true);

  useEffect(() => {
    const wrap = wrapRef.current;
    const strip = stripRef.current;
    if (!wrap || !strip) return;
    const update = () => {
      const atEnd = strip.scrollLeft + strip.clientWidth >= strip.scrollWidth - 1;
      wrap.dataset.end = atEnd ? "true" : "false";
    };
    update();
    strip.addEventListener("scroll", update, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(strip);
    return () => {
      strip.removeEventListener("scroll", update);
      ro.disconnect();
    };
  }, []);

  // Layout effect: la pestaña que llega por la URL queda a la vista antes
  // del primer pintado, sin el salto de un useEffect.
  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const btn = strip.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    if (!btn) return;
    // Centrar la activa, acotado a los extremos de la tira.
    const wanted = btn.offsetLeft + btn.offsetWidth / 2 - strip.clientWidth / 2;
    const left = Math.max(0, Math.min(wanted, strip.scrollWidth - strip.clientWidth));
    strip.scrollTo({ left, behavior: firstScroll.current ? "auto" : "smooth" });
    firstScroll.current = false;
  }, [active]);

  return (
    <div ref={wrapRef} className="mp-conta-tabs" data-end="false">
      <div
        ref={stripRef}
        role="tablist"
        className="mp-seg relative w-full overflow-x-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {tabs.map(([value, label]) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={active === value}
            onClick={() => onSelect(value)}
            className="mp-seg__i shrink-0"
          >
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}

/* ───────────────────────── Tab P&L (D3) ────────────────────────────── */

/**
 * Estado de cuenta vertical del mes: ingresos − CMV − mermas = margen
 * bruto; − gastos = utilidad operativa. Derivado en vivo por el server;
 * acá solo se cachea por mes — el shell invalida al tocar gastos.
 */
function PnlTab({
  month,
  currency,
  cache,
  setCache,
  taxCache,
  setTaxCache,
}: {
  month: string;
  currency: string;
  cache: Record<string, PnlDto>;
  setCache: React.Dispatch<React.SetStateAction<Record<string, PnlDto>>>;
  taxCache: Record<string, TaxSummaryDto>;
  setTaxCache: React.Dispatch<
    React.SetStateAction<Record<string, TaxSummaryDto>>
  >;
}) {
  const t = useTranslations("opErp");
  const locale = useLocale() as Locale;
  const [loadErr, setLoadErr] = useState(false);
  const pnl: PnlDto | undefined = cache[month];
  const tax: TaxSummaryDto | undefined = taxCache[month];

  useEffect(() => {
    // Refetch si falta el P&L o el resumen de impuestos (este último se
    // invalida al cambiar la config de impuesto de ventas).
    if (cache[month] && taxCache[month]) return;
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch(`/api/operator/accounting/pnl?month=${month}`);
        if (!r.ok) throw new Error("load_failed");
        const j = (await r.json()) as { pnl: PnlDto; taxSummary: TaxSummaryDto };
        if (cancelled) return;
        setCache((c) => ({ ...c, [month]: j.pnl }));
        setTaxCache((c) => ({ ...c, [month]: j.taxSummary }));
        setLoadErr(false);
      } catch {
        if (!cancelled) setLoadErr(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [month, cache, setCache, taxCache, setTaxCache]);

  if (pnl === undefined) {
    return loadErr ? (
      <div className="text-xs text-danger">{t("errLoadFailed")}</div>
    ) : (
      <div className="py-6 text-center text-sm text-op-muted">
        {t("loading")}
      </div>
    );
  }

  const money = (cents: number) => formatMoney(cents, { currency, locale });

  return (
    <div className="space-y-4">
      <div className="bg-op-surface border border-op-border rounded-2xl overflow-hidden">
        {/* Ingresos por ventas (netos) + de dónde salen + líneas
            informativas (no son ingreso) */}
        <div className="px-4 py-3 border-b border-op-border">
          <div className="flex items-center justify-between gap-3">
            <span className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted">
              {t("pnlSales")}
            </span>
            <span className="font-display text-2xl tabular-nums">
              {money(pnl.salesCents)}
            </span>
          </div>
          <div className="text-[11px] text-op-muted">{t("pnlSalesNetNote")}</div>
          <div className="mt-1.5 space-y-0.5">
            {pnl.salesDetail && (
              <PnlSalesDetail detail={pnl.salesDetail} money={money} />
            )}
            <div className="flex items-center justify-between gap-3 text-[11px] text-op-muted">
              <span>{t("pnlTips")}</span>
              <span className="tabular-nums">{money(pnl.tipsCents)}</span>
            </div>
            {pnl.taxesCents > 0 && (
              <div className="flex items-center justify-between gap-3 text-[11px] text-op-muted">
                <span>{t("pnlTaxes")}</span>
                <span className="tabular-nums">{money(pnl.taxesCents)}</span>
              </div>
            )}
          </div>
        </div>

        <PnlLine
          label={t("pnlConsumption")}
          value={"− " + money(pnl.consumptionCents)}
        />
        <PnlLine label={t("pnlWaste")} value={"− " + money(pnl.wasteCents)} />
        <PnlSubtotal
          label={t("pnlGrossProfit")}
          value={money(pnl.grossProfitCents)}
          pct={fmtPct(pnl.grossMarginPct, locale)}
        />

        {/* C1 — costo laboral (solo con módulo staff activo): después del
            margen bruto y antes de gastos. La utilidad operativa ya lo
            descuenta server-side. */}
        {pnl.labor !== null && (
          <PnlLabor labor={pnl.labor} currency={currency} />
        )}

        <PnlExpenses pnl={pnl} currency={currency} />

        <PnlSubtotal
          label={t("pnlOperatingProfit")}
          value={money(pnl.operatingProfitCents)}
          pct={fmtPct(pnl.operatingMarginPct, locale)}
          valueCls={profitCls(pnl.operatingProfitCents)}
        />
      </div>

      {/* Impuestos (ERP A3): causados en ventas + pagados en compras. */}
      {tax && (
        <PnlTaxes tax={tax} currency={currency} />
      )}

      {/* Ventas netas (y CMV, cuando hay inventory+recipes) por categoría
          del menú: suman los ingresos ANTES de notas crédito y devoluciones
          (que no tienen categoría) y el CMV del P&L. */}
      {pnl.categoryBreakdown.length > 0 && (
        <PnlCategoryBreakdown
          rows={pnl.categoryBreakdown}
          currency={currency}
        />
      )}

      {/* Prime cost (C1) — CMV + mermas + laboral sobre ingresos. Solo
          con módulo staff activo y ventas en el mes. */}
      {pnl.primeCostPct !== null && (
        <div className="rounded-2xl border border-op-border bg-op-surface px-4 py-3 flex items-center justify-between gap-3">
          <span className="text-[11px] text-op-muted">
            {t("laborPrimeCost")}
          </span>
          <span className="text-sm tabular-nums text-op-muted shrink-0">
            {fmtPct(pnl.primeCostPct, locale)}
          </span>
        </div>
      )}

      {/* Compras recibidas — contexto de caja: NO entra al resultado (el
          costo de lo vendido entra vía CMV). */}
      <div className="rounded-2xl border border-op-border bg-op-surface px-4 py-3 flex items-center justify-between gap-3">
        <span className="text-[11px] text-op-muted">
          {t("pnlPurchasesInfo")}
        </span>
        <span className="text-sm tabular-nums text-op-muted shrink-0">
          {money(pnl.purchasesReceivedCents)}
        </span>
      </div>

      {/* Compró pero no registró consumo: el CMV en 0 mentiría — nunca
          usar compras como CMV disfrazado (regla D3). */}
      {pnl.consumptionCents === 0 && pnl.purchasesReceivedCents > 0 && (
        <div className="rounded-2xl border border-[#C98A2E]/40 bg-[#C98A2E]/10 px-4 py-3 text-sm text-[#7F5A1F]">
          {t("pnlCmvHint")}
        </div>
      )}
    </div>
  );
}

/**
 * Sección de impuestos (ERP A3): impuesto de ventas (INC/IVA) causado
 * embebido en los subtotales, NETO de notas crédito y devoluciones del mes,
 * + impuestos pagados en compras (IVA, INC, retenciones).
 *
 * SÓLO LECTURA. El editor del impuesto de ventas vivió acá, dentro de una
 * tarjeta del estado de resultados, y el dueño lo buscó tres veces sin
 * encontrarlo (y antes facturó a la DIAN en cero sin notarlo). Un dato
 * fiscal del comercio no es un renglón del PYG: ahora se edita en
 * Configuración → Impuestos, y SÓLO ahí — un editor en dos pantallas es lo
 * que dejó a la resolución de numeración con un número en una y otro
 * distinto en el XML.
 */
function PnlTaxes({ tax, currency }: { tax: TaxSummaryDto; currency: string }) {
  const t = useTranslations("opErp");
  const locale = useLocale() as Locale;
  const money = (c: number) => formatMoney(c, { currency, locale });
  const kindLabel = (k: SalesTaxKind) =>
    k === "inc" ? t("taxKindInc") : k === "iva" ? t("taxKindIva") : "";

  const hasAdjustments =
    tax.sales.creditNotes.grossCents !== 0 || tax.sales.refunds.grossCents !== 0;
  const netRates: NetSalesTaxSliceDto[] = tax.sales.net.byRate.length
    ? tax.sales.net.byRate
    : [
        {
          kind: tax.sales.kind,
          pct: tax.sales.pct,
          grossTaxCents: 0,
          creditNoteTaxCents: 0,
          refundTaxCents: 0,
          taxCents: 0,
        },
      ];

  const p = tax.purchases;
  // IVA siempre visible (es lo más común); los demás solo si tienen valor.
  const purchaseRows: Array<{ label: string; cents: number }> = [
    { label: t("taxPurchaseIva"), cents: p.ivaCents },
    { label: t("taxPurchaseInc"), cents: p.incCents },
    { label: t("taxRetefuente"), cents: p.retefuenteCents },
    { label: t("taxReteIva"), cents: p.reteIvaCents },
    { label: t("taxReteIca"), cents: p.reteIcaCents },
  ].filter((r, i) => i === 0 || r.cents > 0);

  return (
    <div className="bg-op-surface border border-op-border rounded-2xl overflow-hidden">
      <div className="px-4 py-3 border-b border-op-border flex items-center justify-between gap-3">
        <span className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted">
          {t("taxSectionTitle")}
        </span>
        {/* Camino al único editor. Sin impuesto configurado va en primario:
            ahí es cuando hay que tocarlo. */}
        <Link
          href="/operator/settings/impuestos"
          className={
            "mp-btn mp-btn--sm " +
            (tax.sales.kind === "none" ? "mp-btn--primary" : "mp-btn--secondary")
          }
        >
          {t("taxConfigButton")}
        </Link>
      </div>

      {/* Impuesto sobre ventas */}
      <div className="px-4 py-2.5 border-b border-op-border">
        <div className="text-[11px] text-op-muted mb-1">
          {t("taxSalesTitle")}
        </div>
        {tax.sales.kind === "none" ? (
          <div className="text-sm text-danger">{t("taxSalesNone")}</div>
        ) : (
          <div className="space-y-0.5">
            {/* Base e impuesto NETOS de las notas crédito aceptadas del mes
                y de las devoluciones sin nota (misma regla que Impuestos
                del período); el bruto queda a la vista cuando algo restó. */}
            <div className="flex items-center justify-between gap-3 text-[11px] text-op-muted">
              <span>{t("taxSalesBase")}</span>
              <span className="tabular-nums">{money(tax.sales.net.baseCents)}</span>
            </div>
            {hasAdjustments && (
              <div className="text-[11px] text-op-muted">{t("taxSalesNetHint")}</div>
            )}
            {/* Una fila por tarifa: lo que cada factura congeló al emitirse.
                Un mes en el que se cambió la tarifa muestra las dos; sin
                impuesto causado, la tarifa configurada en $0. */}
            {netRates.map((r) => (
              <div key={`${r.kind}-${r.pct}`}>
                <div className="flex items-center justify-between gap-3 text-sm">
                  <span>{`${kindLabel(r.kind)} ${r.pct}%`}</span>
                  <span className="tabular-nums">{money(r.taxCents)}</span>
                </div>
                {(r.creditNoteTaxCents !== 0 || r.refundTaxCents !== 0) && (
                  <div className="pl-3 space-y-0.5 text-[11px] text-op-muted">
                    <div className="flex items-center justify-between gap-3">
                      <span>{t("taxSalesGross")}</span>
                      <span className="tabular-nums">{money(r.grossTaxCents)}</span>
                    </div>
                    {r.creditNoteTaxCents !== 0 && (
                      <div className="flex items-center justify-between gap-3">
                        <span>{t("taxSalesCreditNotes")}</span>
                        <span className="tabular-nums">{"− " + money(r.creditNoteTaxCents)}</span>
                      </div>
                    )}
                    {r.refundTaxCents !== 0 && (
                      <div className="flex items-center justify-between gap-3">
                        <span>{t("taxSalesRefunds")}</span>
                        <span className="tabular-nums">{"− " + money(r.refundTaxCents)}</span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Impuestos de compras */}
      <div className="px-4 py-2.5">
        <div className="text-[11px] text-op-muted mb-1">
          {t("taxPurchasesTitle")}
        </div>
        <div className="space-y-0.5">
          {purchaseRows.map((r) => (
            <div
              key={r.label}
              className="flex items-center justify-between gap-3 text-sm"
            >
              <span className={r.cents === 0 ? "text-op-muted" : undefined}>
                {r.label}
              </span>
              <span className="tabular-nums">{money(r.cents)}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/**
 * Cómo se llega a los ingresos por ventas: precio de carta − descuentos −
 * impuesto incluido − notas crédito − devoluciones. Las restas que valen
 * cero no se muestran (salvo el impuesto, que siempre está en juego).
 */
function PnlSalesDetail({
  detail,
  money,
}: {
  detail: NonNullable<PnlDto["salesDetail"]>;
  money: (cents: number) => string;
}) {
  const t = useTranslations("opErp");
  const rows: Array<{ key: string; label: string; cents: number; minus: boolean }> = [
    { key: "list", label: t("pnlSalesList"), cents: detail.listCents, minus: false },
    { key: "discount", label: t("pnlSalesDiscounts"), cents: detail.discountCents, minus: true },
    { key: "tax", label: t("pnlSalesIncludedTax"), cents: detail.includedTaxCents, minus: true },
    { key: "notes", label: t("pnlSalesCreditNotes"), cents: detail.creditNotesCents, minus: true },
    { key: "refunds", label: t("pnlSalesRefunds"), cents: detail.refundsCents, minus: true },
  ].filter((r) => !r.minus || r.key === "tax" || r.cents !== 0);
  return (
    <>
      {rows.map((r) => (
        <div
          key={r.key}
          className="flex items-center justify-between gap-3 text-[11px] text-op-muted"
        >
          <span>{r.label}</span>
          <span className="tabular-nums">
            {(r.minus ? "− " : "") + money(r.cents)}
          </span>
        </div>
      ))}
    </>
  );
}

/** Línea de deducción del estado de cuenta (− CMV, − Mermas). */
function PnlLine({ label, value }: { label: string; value: string }) {
  return (
    <div className="px-4 py-2.5 border-b border-op-border flex items-center justify-between gap-3">
      <span className="text-sm text-op-muted">{label}</span>
      <span className="text-sm tabular-nums shrink-0">{value}</span>
    </div>
  );
}

/**
 * Línea "− Costo laboral" (C1): base salarial mensual (Σ salarios de
 * activos, fija) + recargos festivo/dominical en el caption. Badge
 * discreto cuando hay empleados activos sin salario (no entran a la base
 * — el total está subestimado y el operador debe saberlo).
 */
function PnlLabor({
  labor,
  currency,
}: {
  labor: NonNullable<PnlDto["labor"]>;
  currency: string;
}) {
  const t = useTranslations("opErp");
  const locale = useLocale() as Locale;
  const money = (cents: number) => formatMoney(cents, { currency, locale });

  return (
    <div className="px-4 py-2.5 border-b border-op-border">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm text-op-muted">{t("laborPnlLine")}</span>
        <span className="text-sm tabular-nums shrink-0">
          {"− " + money(labor.totalCents)}
        </span>
      </div>
      <div className="mt-0.5 flex items-center justify-between gap-3 flex-wrap">
        <span className="text-[11px] text-op-muted tabular-nums">
          {/* Base salarial + recargos; faltas se anexan solo si existen. */}
          {[
            t("laborPnlBreakdown", {
              base: money(labor.baseSalaryCents),
              surcharge: money(labor.surchargeCents),
            }),
            labor.absentShifts > 0
              ? t("absentCount", { count: labor.absentShifts })
              : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
        {labor.missingSalaryEmployees > 0 && (
          <span className="px-2 h-5 inline-flex items-center rounded-full bg-[#C98A2E]/10 text-[#7F5A1F] text-[10px] font-medium shrink-0">
            {t("laborMissingSalaryEmployees", {
              count: labor.missingSalaryEmployees,
            })}
          </span>
        )}
      </div>
    </div>
  );
}

/** Subtotal con % (margen bruto / utilidad operativa). */
function PnlSubtotal({
  label,
  value,
  pct,
  valueCls,
}: {
  label: string;
  value: string;
  pct: string;
  valueCls?: string;
}) {
  return (
    <div className="px-4 py-3 border-b border-op-border last:border-b-0 bg-op-bg/50 flex items-center justify-between gap-3">
      <span className="text-sm font-medium">{label}</span>
      <div className="text-right shrink-0">
        <div
          className={
            "text-sm font-medium tabular-nums" +
            (valueCls ? " " + valueCls : "")
          }
        >
          {value}
        </div>
        <div className="text-[11px] text-op-muted tabular-nums">{pct}</div>
      </div>
    </div>
  );
}

/**
 * Línea de gastos con desglose por categoría (orden desc del server).
 * Con más de 4 categorías el desglose se colapsa (cerrado por defecto,
 * mismo criterio que TemplatesSection) para no ahogar el estado.
 */
function PnlExpenses({ pnl, currency }: { pnl: PnlDto; currency: string }) {
  const t = useTranslations("opErp");
  const locale = useLocale() as Locale;
  const [open, setOpen] = useState(false);
  const collapsible = pnl.expensesByCategory.length > 4;
  const showBreakdown =
    pnl.expensesByCategory.length > 0 && (!collapsible || open);

  const header = (
    <>
      <span className="text-sm text-op-muted">
        {t("pnlExpenses")}
        {collapsible && (
          <span className="ml-2 text-[11px]">
            {(open ? "▾ " : "▸ ") +
              t("pnlExpenseCategories", {
                count: pnl.expensesByCategory.length,
              })}
          </span>
        )}
      </span>
      <span className="text-sm tabular-nums shrink-0">
        {"− " + formatMoney(pnl.expensesCents, { currency, locale })}
      </span>
    </>
  );

  return (
    <div className="border-b border-op-border">
      {collapsible ? (
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="w-full min-h-[44px] px-4 py-2.5 flex items-center justify-between gap-3 text-left hover:bg-op-bg"
        >
          {header}
        </button>
      ) : (
        <div className="px-4 py-2.5 flex items-center justify-between gap-3">
          {header}
        </div>
      )}
      {showBreakdown && (
        <div className="px-4 pb-2.5 space-y-1">
          {pnl.expensesByCategory.map((e) => (
            <div
              key={e.source ?? e.category}
              className="flex items-center justify-between gap-3 text-[11px] text-op-muted"
            >
              <span className="min-w-0 pl-3">
                {e.source === "non_inventory_purchases" ? t("nonInventoryPurchases") : e.category}
                {e.source === "non_inventory_purchases" && (
                  <span className="block mt-1 text-[10px]">{t("nonInventoryPurchasesTiming")}</span>
                )}
              </span>
              <span className="tabular-nums shrink-0">
                {formatMoney(e.amountCents, { currency, locale })}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Ventas (y CMV) por categoría del menú — una fila por categoría con
 * Ventas, CMV y Margen (ventas − CMV, con % si ventas>0), en el mismo
 * orden desc que trae el server, más una fila de total al pie que cuadra
 * con las líneas de Ingresos/CMV del P&L. Si TODOS los CMV vienen en 0
 * (sin inventory+recipes, o nada consumido) se ocultan las columnas
 * CMV/Margen y queda solo Ventas por categoría, para no llenar de ceros.
 */
function PnlCategoryBreakdown({
  rows,
  currency,
}: {
  rows: PnlDto["categoryBreakdown"];
  currency: string;
}) {
  const t = useTranslations("opErp");
  const locale = useLocale() as Locale;
  const money = (cents: number) => formatMoney(cents, { currency, locale });
  const { sort, setSort, toggle: toggleSort } = useClientTableSort<PnlCategorySortColumn>();
  const sortedRows = useMemo(() => sortPnlCategoryRows(rows, sort), [rows, sort]);
  const pnlSortCols = useMemo(
    () =>
      PNL_CATEGORY_SORT_COLUMNS.map((key) => ({
        key,
        label: {
          category: t("catColCategory"),
          sales: t("catColSales"),
          cmv: t("catColCmv"),
          margin: t("catColMargin"),
        }[key],
      })),
    [t],
  );

  // Con algún CMV atribuido mostramos las columnas de costo/margen; si
  // todo es 0 (sin inventory+recipes) sería una columna de puros ceros.
  const showCmv = rows.some((r) => r.cmvCents > 0);

  const totals = rows.reduce(
    (acc, r) => ({
      salesCents: acc.salesCents + r.salesCents,
      cmvCents: acc.cmvCents + r.cmvCents,
    }),
    { salesCents: 0, cmvCents: 0 },
  );
  const totalMarginCents = totals.salesCents - totals.cmvCents;

  return (
    <section className="bg-op-surface border border-op-border rounded-2xl overflow-hidden">
      <MobileTableSort sort={sort} columns={pnlSortCols} hideAbove="sm" onSortChange={setSort} className="mx-4 mt-3 mb-0" />
      <div className="px-4 py-3 border-b border-op-border">
        <span className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted">
          {t("pnlSalesByCategory")}
        </span>
        <div className="mt-0.5 text-[11px] text-op-muted">
          {t("pnlSalesByCategoryNote")}
        </div>
      </div>

      {/* Escritorio (#693): tabla con colgroup/tfoot para totales alineados. */}
      <div className="hidden sm:block overflow-x-auto">
        <table className="w-full min-w-full border-collapse text-sm">
          <colgroup>
            <col className="min-w-[7rem]" />
            {showCmv ? (
              <>
                <col />
                <col />
                <col />
              </>
            ) : (
              <col />
            )}
          </colgroup>
          <thead>
            <tr className="border-b border-op-border text-[10px] font-mono tracking-[0.1em] uppercase text-op-muted">
              <SortableTh
                column="category"
                label={t("catColCategory")}
                sort={sort}
                onSort={toggleSort}
                className="px-4 py-2 font-normal"
              />
              <SortableTh
                column="sales"
                label={t("catColSales")}
                sort={sort}
                onSort={toggleSort}
                align="right"
                className="px-3 py-2 font-normal whitespace-nowrap tabular-nums"
              />
              {showCmv && (
                <>
                  <SortableTh
                    column="cmv"
                    label={t("catColCmv")}
                    sort={sort}
                    onSort={toggleSort}
                    align="right"
                    className="px-3 py-2 font-normal whitespace-nowrap tabular-nums"
                  />
                  <SortableTh
                    column="margin"
                    label={t("catColMargin")}
                    sort={sort}
                    onSort={toggleSort}
                    align="right"
                    className="px-3 py-2 font-normal whitespace-nowrap tabular-nums"
                  />
                </>
              )}
            </tr>
          </thead>
          <tbody className="divide-y divide-op-border">
            {sortedRows.map((r) => {
              const marginCents = r.salesCents - r.cmvCents;
              const marginPct =
                r.salesCents > 0 ? (marginCents / r.salesCents) * 100 : null;
              return (
                <tr key={r.category}>
                  <th scope="row" className="px-4 py-2.5 text-left font-normal min-w-0 max-w-[14rem] truncate">
                    {r.category}
                  </th>
                  <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">
                    {money(r.salesCents)}
                  </td>
                  {showCmv && (
                    <>
                      <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap text-op-muted">
                        {money(r.cmvCents)}
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">
                        <span className="block">{money(marginCents)}</span>
                        <span className="block text-[10px] text-op-muted">
                          {fmtPct(marginPct, locale)}
                        </span>
                      </td>
                    </>
                  )}
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr className="border-t border-op-border bg-op-bg/50 font-medium">
              <th scope="row" className="px-4 py-2.5 text-left font-medium">
                {t("catTotal")}
              </th>
              <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">
                {money(totals.salesCents)}
              </td>
              {showCmv && (
                <>
                  <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap text-op-muted">
                    {money(totals.cmvCents)}
                  </td>
                  <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">
                    {money(totalMarginCents)}
                  </td>
                </>
              )}
            </tr>
          </tfoot>
        </table>
      </div>

      {/* Móvil: tarjetas con rótulos (misma fuente de orden que la tabla). */}
      <div className="sm:hidden">
        {sortedRows.map((r) => {
          const marginCents = r.salesCents - r.cmvCents;
          const marginPct =
            r.salesCents > 0 ? (marginCents / r.salesCents) * 100 : null;
          return (
            <div
              key={r.category}
              className="px-4 py-2.5 border-b border-op-border last:border-b-0 flex flex-col gap-1"
            >
              <span className="min-w-0 text-sm truncate">{r.category}</span>
              {showCmv ? (
                <div className="grid grid-cols-3 gap-x-3">
                  <CatCell label={t("catColSales")}>
                    <span className="text-sm tabular-nums">{money(r.salesCents)}</span>
                  </CatCell>
                  <CatCell label={t("catColCmv")}>
                    <span className="text-sm tabular-nums text-op-muted">{money(r.cmvCents)}</span>
                  </CatCell>
                  <CatCell label={t("catColMargin")} wide>
                    <span className="block text-sm tabular-nums">{money(marginCents)}</span>
                    <span className="block text-[10px] text-op-muted tabular-nums">
                      {fmtPct(marginPct, locale)}
                    </span>
                  </CatCell>
                </div>
              ) : (
                <span className="text-sm tabular-nums shrink-0">{money(r.salesCents)}</span>
              )}
            </div>
          );
        })}
        <div className="px-4 py-2.5 bg-op-bg/50 flex flex-col gap-1 font-medium">
          <span className="min-w-0 text-sm">{t("catTotal")}</span>
          {showCmv ? (
            <div className="grid grid-cols-3 gap-x-3">
              <CatCell label={t("catColSales")}>
                <span className="text-sm tabular-nums">{money(totals.salesCents)}</span>
              </CatCell>
              <CatCell label={t("catColCmv")}>
                <span className="text-sm tabular-nums text-op-muted">{money(totals.cmvCents)}</span>
              </CatCell>
              <CatCell label={t("catColMargin")} wide>
                <span className="text-sm tabular-nums">{money(totalMarginCents)}</span>
              </CatCell>
            </div>
          ) : (
            <span className="text-sm tabular-nums shrink-0">{money(totals.salesCents)}</span>
          )}
        </div>
      </div>
    </section>
  );
}

function CatCell({
  label,
  wide,
  children,
}: {
  label: string;
  wide?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className={"min-w-0 text-right " + (wide ? "min-w-[4.5rem]" : "")}>
      <span className="block font-mono text-[9px] uppercase tracking-wider text-op-muted">{label}</span>
      {children}
    </div>
  );
}

/* ─────────────────────── Tab Libros (D5) ───────────────────────────── */

/**
 * Libros de ventas y compras del mes con export CSV. Sub-toggle
 * Ventas/Compras (el estado vive en el shell para sobrevivir al cambio
 * de tab) + caché por book+mes. El export es un link directo: el server
 * pone Content-Disposition y el browser descarga solo.
 */
function BooksTab({
  month,
  currency,
  book,
  setBook,
  cache,
  setCache,
}: {
  month: string;
  currency: string;
  book: Book;
  setBook: (b: Book) => void;
  cache: Record<string, BookPayload>;
  setCache: React.Dispatch<React.SetStateAction<Record<string, BookPayload>>>;
}) {
  const t = useTranslations("opErp");
  const [loadErr, setLoadErr] = useState(false);
  const cacheKey = `${book}:${month}`;
  const data = cache[cacheKey];

  useEffect(() => {
    if (cache[cacheKey]) return;
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch(
          `/api/operator/accounting/books?book=${book}&month=${month}`,
        );
        if (!r.ok) throw new Error("load_failed");
        const j = (await r.json()) as BookPayload;
        if (cancelled) return;
        setCache((c) => ({ ...c, [cacheKey]: j }));
        setLoadErr(false);
      } catch {
        if (!cancelled) setLoadErr(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [cacheKey, book, month, cache, setCache]);

  return (
    <div className="space-y-4">
      {/* Sub-toggle Ventas / Compras + export CSV del libro activo */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="mp-seg" role="tablist">
          {(
            [
              ["sales", t("bookSales")],
              ["purchases", t("bookPurchases")],
            ] as [Book, string][]
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={book === value}
              onClick={() => setBook(value)}
              className="mp-seg__i"
            >
              {label}
            </button>
          ))}
        </div>
        <a
          href={`/api/operator/accounting/export?book=${book}&month=${month}`}
          className="mp-btn mp-btn--secondary mp-btn--sm"
        >
          {t("exportCsv")}
        </a>
      </div>

      {data === undefined ? (
        loadErr ? (
          <div className="text-xs text-danger">{t("errLoadFailed")}</div>
        ) : (
          <div className="py-6 text-center text-sm text-op-muted">
            {t("loading")}
          </div>
        )
      ) : data.book === "sales" ? (
        <SalesBookView data={data} currency={currency} />
      ) : (
        <PurchasesBookView data={data} currency={currency} />
      )}

      {/* Gastos: tercer libro exportable — link discreto (la vista ya
          vive en el tab Gastos; acá solo el CSV para el contador). */}
      <div className="text-center">
        <a
          href={`/api/operator/accounting/export?book=expenses&month=${month}`}
          className="text-[11px] text-op-muted underline hover:text-ink"
        >
          {t("exportExpensesCsv")}
        </a>
      </div>

      {/* Reporte consolidado para el contador: un Excel con Ventas,
          Retenciones, Costos de ventas e Inventarios. */}
      <a
        href={`/api/operator/accounting/report?month=${month}`}
        className="mp-btn mp-btn--primary mp-btn--block"
      >
        {t("repDownloadExcel")}
      </a>
      <p className="text-[11px] text-op-muted text-center -mt-2">
        {t("repDownloadHint")}
      </p>
    </div>
  );
}

/** Fila label/valor de los resúmenes de libro. */
function SummaryLine({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-3 text-[11px]">
      <span className="text-op-muted truncate">{label}</span>
      <span className="tabular-nums shrink-0">{value}</span>
    </div>
  );
}

/** Libro de ventas: resumen del mes + órdenes pagadas. */
function SalesBookView({
  data,
  currency,
}: {
  data: SalesBookPayload;
  currency: string;
}) {
  const t = useTranslations("opErp");
  const locale = useLocale() as Locale;
  const money = (cents: number) => formatMoney(cents, { currency, locale });
  const methodLabel = (method: string) => {
    const key = PAY_METHOD_KEYS[method];
    return key ? t(key) : method;
  };
  const creditNotes = data.creditNotes ?? [];
  const creditNoteTotal = creditNotes.reduce((s, n) => s + n.totalCents, 0);

  return (
    <>
      <div className="bg-op-surface border border-op-border rounded-2xl overflow-hidden">
        <div className="px-4 py-3 border-b border-op-border flex items-center justify-between gap-3">
          <span className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted">
            {t("bookOrdersCount", { count: data.totals.count })}
          </span>
          <span className="font-display text-2xl tabular-nums">
            {money(data.totals.totalCents)}
          </span>
        </div>
        <div className="px-4 py-2.5 space-y-1">
          <SummaryLine
            label={t("csvSubtotal")}
            value={money(data.totals.subtotalCents)}
          />
          <SummaryLine
            label={t("csvTip")}
            value={money(data.totals.tipCents)}
          />
          <SummaryLine
            label={t("csvTax")}
            value={money(data.totals.taxCents)}
          />
          {creditNotes.length > 0 && (
            <>
              <SummaryLine
                label={t("bookCreditNotes", { count: creditNotes.length })}
                value={money(-creditNoteTotal)}
              />
              <SummaryLine
                label={t("bookNetOfCreditNotes")}
                value={money(data.totals.totalCents - creditNoteTotal)}
              />
            </>
          )}
        </div>
        {data.totals.byMethod.length > 0 && (
          <div className="px-4 py-2.5 border-t border-op-border space-y-1">
            <div className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted mb-1.5">
              {t("bookByMethod")}
            </div>
            {data.totals.byMethod.map((m) => (
              <SummaryLine
                key={m.method}
                label={methodLabel(m.method)}
                value={money(m.amountCents)}
              />
            ))}
          </div>
        )}
      </div>

      {data.orders.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-op-border bg-op-surface/50 p-8 text-center text-sm text-op-muted">
          {t("bookSalesEmpty")}
        </div>
      ) : (
        <div className="bg-op-surface border border-op-border rounded-2xl overflow-hidden">
          {data.orders.map((o) => (
            <div
              key={o.id}
              className="px-4 py-2.5 border-b border-op-border last:border-b-0"
            >
              <div className="flex items-center gap-3">
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-sm font-medium shrink-0" title={o.shortCode}>
                      {displayOrderCode(o.shortCode)}
                    </span>
                    <span className="text-sm text-op-muted truncate">
                      {o.orderType === "pickup"
                        ? t("bookPickup")
                        : o.table
                          ? (o.table.label ??
                            t("bookTable", {
                              // String: ICU agruparía miles en un number.
                              number: String(o.table.number),
                            }))
                          : "—"}
                    </span>
                  </div>
                  <div className="text-[11px] text-op-muted mt-0.5 truncate">
                    {formatDate(o.paidAt, { locale, dateStyle: "short" })}
                    {o.simpleInvoice &&
                      ` · ${t("invoiceLabel", {
                        // String: ICU agruparía miles (Factura 1.234).
                        number: String(o.simpleInvoice.invoiceNumber),
                      })}`}
                  </div>
                </div>
                <div className="text-right shrink-0">
                  <div className="text-sm font-medium tabular-nums">
                    {money(o.totalCents)}
                  </div>
                  {o.tipCents > 0 && (
                    <div className="text-[11px] text-op-muted mt-0.5 tabular-nums">
                      {t("bookTipLine", { amount: money(o.tipCents) })}
                    </div>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {creditNotes.length > 0 && (
        <div className="bg-op-surface border border-op-border rounded-2xl overflow-hidden">
          <div className="px-4 py-2.5 border-b border-op-border">
            <div className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted">
              {t("bookCreditNotesTitle")}
            </div>
            <p className="text-[11px] text-op-muted mt-0.5">{t("bookCreditNotesHint")}</p>
          </div>
          {creditNotes.map((n) => (
            <div
              key={n.id}
              className="px-4 py-2.5 border-b border-op-border last:border-b-0 flex items-center gap-3"
            >
              <div className="flex-1 min-w-0">
                <div className="text-sm font-medium truncate">
                  {t("bookCreditNoteLine", { number: n.documentNumber, invoice: n.invoiceNumber })}
                </div>
                <div className="text-[11px] text-op-muted mt-0.5 truncate">
                  {formatDate(`${n.date}T12:00:00Z`, { locale, dateStyle: "short", timeStyle: undefined, timeZone: "UTC" })}
                  {n.customerName ? ` · ${n.customerName}` : ""}
                </div>
              </div>
              <div className="text-sm font-medium tabular-nums shrink-0">
                {money(-n.totalCents)}
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/** Libro de compras: recibido / por pagar + OCs recibidas en el mes. */
function PurchasesBookView({
  data,
  currency,
}: {
  data: PurchasesBookPayload;
  currency: string;
}) {
  const t = useTranslations("opErp");
  const locale = useLocale() as Locale;
  const money = (cents: number) => formatMoney(cents, { currency, locale });

  return (
    <>
      <div className="bg-op-surface border border-op-border rounded-2xl overflow-hidden">
        <div className="px-4 py-3 border-b border-op-border flex items-center justify-between gap-3">
          <span className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted">
            {t("bookReceivedTotal")}
          </span>
          <span className="font-display text-2xl tabular-nums">
            {money(data.totals.receivedCents)}
          </span>
        </div>
        <div className="px-4 py-2.5 space-y-1">
          <SummaryLine
            label={t("unpaidTotalLabel")}
            value={money(data.totals.unpaidCents)}
          />
          <div className="text-[11px] text-op-muted">
            {t("bookPurchasesCount", { count: data.totals.count })}
          </div>
        </div>
      </div>

      {data.rows.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-op-border bg-op-surface/50 p-8 text-center text-sm text-op-muted">
          {t("bookPurchasesEmpty")}
        </div>
      ) : (
        <div className="bg-op-surface border border-op-border rounded-2xl overflow-hidden">
          {data.rows.map((r) => {
            const overdue =
              !r.paidAt &&
              r.invoiceDueAt !== null &&
              new Date(r.invoiceDueAt).getTime() < NOW_MS;
            return (
              <div
                key={r.id}
                className="px-4 py-2.5 border-b border-op-border last:border-b-0"
              >
                <div className="flex items-center gap-3">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="text-sm font-medium shrink-0">
                        {t("poNumber", {
                          number: String(r.number).padStart(4, "0"),
                        })}
                      </span>
                      <span className="text-sm text-op-muted truncate">
                        {r.supplierName}
                      </span>
                    </div>
                    <div className="text-[11px] mt-0.5 truncate">
                      <span className="text-op-muted">
                        {formatDate(r.receivedAt, {
                          locale,
                          timeStyle: undefined,
                        })}
                        {" · "}
                        {r.supplierInvoiceNumber
                          ? t("invoiceLabel", {
                              number: r.supplierInvoiceNumber,
                            })
                          : t("noInvoiceNumber")}
                      </span>
                      {r.invoiceDueAt !== null && (
                        <span
                          className={
                            overdue
                              ? "text-danger font-medium"
                              : "text-op-muted"
                          }
                        >
                          {" · "}
                          {t("dueLabel", {
                            date: formatDate(r.invoiceDueAt, {
                              locale,
                              timeStyle: undefined,
                            }),
                          })}
                          {overdue && ` · ${t("overdueLabel")}`}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="text-sm font-medium tabular-nums">
                      {money(r.receivedCents)}
                    </div>
                    <span
                      className={
                        "px-2 h-5 inline-flex items-center rounded-full text-[10px] font-medium mt-0.5 " +
                        (r.paidAt
                          ? "bg-ok/10 text-[#1E5339]"
                          : "bg-[#C98A2E]/10 text-[#7F5A1F]")
                      }
                    >
                      {r.paidAt ? t("bookPaidBadge") : t("bookUnpaidBadge")}
                    </span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
