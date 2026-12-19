"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@/i18n/config";
import { AppDialog } from "@/components/ui/AppDialog";
import { scrollDialogBodyScroll, scrollDialogStickyHeaderOp } from "@/components/ui/scrollDialogStickyHeader";
import { formatDate, formatMoney } from "@/lib/format";
import { formatBaseQty } from "@/lib/erp/units";
import { REFERENCE_PRICE_QTY_BASE, referencePriceUnit } from "@/lib/erp/ingredientPrice";
import { MovementList } from "../../inventario/MovementList";
import { KIND_LABEL_KEYS, LEDGER_FILTER_KINDS, type LedgerHead } from "../../inventario/types";
import type { Ingredient } from "./types";

/**
 * «Movimientos» de un insumo, sin salir de Insumos: hoja completa en el
 * celular y hoja lateral desde 768 px. Arriba, el insumo con su existencia,
 * su costo promedio y su valor; abajo, el kardex (lo más reciente primero,
 * con el saldo después de cada movimiento) con filtro por tipo y «Cargar
 * más». La ✕ queda fija: la cabecera va fuera del área que desplaza.
 */
export function IngredientMovementsPanel({
  ingredient,
  currency,
  onMerge,
  onClose,
}: {
  ingredient: Ingredient;
  currency: string;
  onMerge: () => void;
  onClose: () => void;
}) {
  const t = useTranslations("opErp");
  const locale = useLocale() as Locale;
  const [kind, setKind] = useState("");
  // La existencia que trae el servidor con el kardex (la de la página puede ser de antes).
  const [head, setHead] = useState<LedgerHead | null>(null);
  const qtyBase = head?.qtyBase ?? ingredient.stockLevel?.qtyBase ?? 0;
  const valueCents = head?.totalValueCents ?? ingredient.stockLevel?.totalValueCents ?? 0;
  const tracked = head?.trackInventory ?? ingredient.trackInventory;
  const qty = (qtyBase < 0 ? "−" : "") + formatBaseQty(Math.abs(qtyBase), ingredient.measureKind, locale);
  const money = (cents: number) => (cents < 0 ? "−" : "") + formatMoney(Math.abs(cents), { currency, locale });
  // Costo promedio por kg/L/un: valor ÷ existencia (solo con existencia positiva).
  // Mismo formato que la columna «Costo» de la lista (por kg, L o un, con 2 decimales).
  const avg = qtyBase > 0 && valueCents >= 0
    ? `${formatMoney(Math.round((valueCents / qtyBase) * REFERENCE_PRICE_QTY_BASE), { currency, locale, fractionDigits: 2 })}/${referencePriceUnit(ingredient.measureKind)}`
    : null;
  const inventoryHref = `/operator/inventario?tab=movimientos&insumo=${encodeURIComponent(ingredient.id)}`;

  return (
    <AppDialog
      label={t("insMovPanelLabel", { name: ingredient.name })}
      onClose={onClose}
      className="mp-fullscreen md:left-auto! md:w-[min(36rem,100vw)]! md:border-l! md:border-op-border!"
    >
      <div className="flex h-full min-h-0 flex-col overflow-hidden pt-[env(safe-area-inset-top)] md:pt-0">
        <div className={`${scrollDialogStickyHeaderOp} rounded-none! pl-[calc(1.25rem+env(safe-area-inset-left))]`}>
          <div className="min-w-0">
            <p className="font-mono text-[10px] tracking-[0.14em] uppercase text-op-muted">{t("insMovSubtitle")}</p>
            <h2 className="font-display text-2xl leading-tight break-words">{ingredient.name}</h2>
            <dl className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs">
              <div className="flex items-baseline gap-1.5">
                <dt className="text-op-muted">{t("insMovStock")}</dt>
                <dd className={"font-medium tabular-nums whitespace-nowrap " + (qtyBase < 0 ? "text-danger" : "")} data-ledger-stock>{qty}</dd>
              </div>
              {avg && (
                <div className="flex items-baseline gap-1.5">
                  <dt className="text-op-muted">{t("insMovAvgCost")}</dt>
                  <dd className="font-medium tabular-nums whitespace-nowrap">{avg}</dd>
                </div>
              )}
              <div className="flex items-baseline gap-1.5">
                <dt className="text-op-muted">{t("insMovValue")}</dt>
                <dd className="font-medium tabular-nums whitespace-nowrap">{money(valueCents)}</dd>
              </div>
            </dl>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("closeSheet")}
            className="text-op-muted text-sm shrink-0 min-h-[44px] min-w-[44px] -mt-2 mr-[calc(-0.5rem+env(safe-area-inset-right))]"
          >
            {"✕"}
          </button>
        </div>

        <div className={`${scrollDialogBodyScroll} space-y-3 pt-4 pb-[calc(1.25rem+env(safe-area-inset-bottom))] pl-[calc(1.25rem+env(safe-area-inset-left))] pr-[calc(1.25rem+env(safe-area-inset-right))]`}>
          {ingredient.active && (
            <button type="button" className="mp-btn mp-btn--secondary" onClick={onMerge}>{t("mergeAction")}</button>
          )}
          {head?.merges?.map(({ sourceName, targetName, actor, at }, index) => (
            <div key={index} className="rounded-xl border border-op-border bg-op-bg p-3 text-sm [overflow-wrap:anywhere]">
              <p>{t("mergeHistory", { source: sourceName, target: targetName, actor })}</p>
              <time dateTime={at} className="text-xs text-op-muted whitespace-nowrap">{formatDate(at, { locale })}</time>
            </div>
          ))}
          {!tracked && (
            <p className="rounded-xl border border-op-border bg-op-bg px-3 py-2 text-xs text-op-muted">{t("insMovUntracked")}</p>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <select
              value={kind}
              onChange={(e) => setKind(e.target.value)}
              aria-label={t("insMovFilterLabel")}
              className="mp-inv-select min-w-0 max-w-full"
            >
              <option value="">{t("insMovFilterAll")}</option>
              {LEDGER_FILTER_KINDS.map((value) => (
                <option key={value} value={value}>{t(KIND_LABEL_KEYS[value])}</option>
              ))}
            </select>
            <a href={inventoryHref} className="text-xs font-medium underline underline-offset-2 hover:text-ink whitespace-nowrap">
              {t("insMovSeeInInventory")}
            </a>
          </div>
          <MovementList
            key={kind || "all"}
            variant="ledger"
            ingredientId={ingredient.id}
            kind={kind || null}
            currency={currency}
            emptyText={t(kind ? "insMovEmptyKind" : "insMovEmpty")}
            onHead={setHead}
          />
        </div>
      </div>
    </AppDialog>
  );
}
