"use client";

// Ítems de un gasto con VARIOS ítems (como las líneas de una orden de
// compra): cada tarjeta trae su descripción, valor, impuesto, descuento,
// cuenta (con «Sugerir con IA») y centro de costos, y se puede duplicar o
// quitar. Debajo, los totales en vivo del documento. Con UN ítem la hoja
// del gasto usa sus campos de siempre (ver ExpenseSheet).

import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@/i18n/config";
import { formatMoney } from "@/lib/format";
import { MoneyInput } from "@/components/MoneyInput";
import { AccountCombobox } from "@/components/accounts/AccountCombobox";
import { sanitizeDecimalInput } from "@/lib/decimalInput";
import { expenseIvaByRate, type ResolvedExpenseLine } from "@/lib/erp/expenseLines";
import type { ExpenseAmounts } from "@/lib/erp/expenseTax";
import { TaxSelect } from "../compras/oc/cells";
import { ComboField, Field, inputCls } from "./expenseFormFields";
import { suggestedIncRaw, type ItemDraft } from "./expenseItemsDraft";

export type ItemAccountRef = { code: string; name: string; type: string; postable: boolean };

/** Mensaje de «Sugerir con IA» bajo la cuenta de un ítem. */
export type ItemAiState = { busy: boolean; text: string; tone: "ok" | "warn" };

export function ExpenseItemCard({
  item,
  index,
  line,
  currency,
  rates,
  accounts,
  centers,
  missingCenterName,
  ai,
  aiLocked,
  invalid,
  disabled,
  onChange,
  onDuplicate,
  onRemove,
  onSuggestAccount,
  onAccountPicked,
}: {
  item: ItemDraft;
  index: number;
  /** El ítem resuelto (base, IVA, descuentos) con el cálculo del servidor. */
  line: ResolvedExpenseLine | undefined;
  currency: string;
  rates: number[];
  accounts: ItemAccountRef[];
  centers: Array<{ id: string; name: string }> | null;
  /** Nombre del centro guardado que ya no está activo (para no perderlo). */
  missingCenterName?: string | null;
  ai: ItemAiState | null;
  /** Otra sugerencia en vuelo (una a la vez) o guardando. */
  aiLocked: boolean;
  invalid: boolean;
  disabled: boolean;
  onChange: (patch: Partial<ItemDraft>) => void;
  onDuplicate: () => void;
  onRemove: () => void;
  onSuggestAccount: () => void;
  onAccountPicked: (code: string) => void;
}) {
  const t = useTranslations("opErp");
  const locale = useLocale() as Locale;
  const money = (c: number) => formatMoney(c, { currency, locale, fractionDigits: "auto" });
  const n = index + 1;
  const id = (part: string) => `expense-item-${index}-${part}`;
  const lineTotal = line ? line.baseCents + line.ivaCents + line.incCents : 0;
  const discount = line ? line.discountCents + line.orderDiscountCents : 0;
  return (
    <li
      className="rounded-xl border border-op-border bg-op-surface p-3 space-y-3"
      aria-label={t("expenseItemN", { n })}
      data-testid="expense-item"
    >
      <div className="flex items-center gap-2">
        <span className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted shrink-0">
          {t("expenseItemN", { n })}
        </span>
        <span className="flex-1 min-w-0 text-right text-sm font-medium tabular-nums whitespace-nowrap">
          {lineTotal > 0 ? money(lineTotal) : ""}
        </span>
        <button
          type="button"
          onClick={onDuplicate}
          disabled={disabled}
          aria-label={t("expenseItemDuplicate", { n })}
          title={t("expenseItemDuplicate", { n })}
          className="inline-flex items-center justify-center min-h-[44px] min-w-[44px] rounded-[var(--radius-btn)] text-op-muted hover:text-op-text disabled:opacity-40"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <rect x="9" y="9" width="11" height="11" rx="2" />
            <path d="M5 15V6a2 2 0 0 1 2-2h9" />
          </svg>
        </button>
        <button
          type="button"
          onClick={onRemove}
          disabled={disabled}
          aria-label={t("expenseItemRemove", { n })}
          title={t("expenseItemRemove", { n })}
          className="inline-flex items-center justify-center min-h-[44px] min-w-[44px] rounded-[var(--radius-btn)] text-op-muted hover:text-danger disabled:opacity-40"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />
          </svg>
        </button>
      </div>

      <Field label={t("expenseItemDescription")}>
        <input
          type="text"
          value={item.description}
          onChange={(e) => onChange({ description: e.target.value })}
          placeholder={t("expenseItemDescriptionPlaceholder")}
          maxLength={300}
          className={inputCls}
        />
      </Field>

      {/* El descuento lleva al lado su botón %/valor: su columna es más ancha. */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.35fr)_minmax(0,1fr)]">
        <div className="col-span-2 sm:col-span-1">
          <Field label={t("expenseItemAmount")} required>
            <MoneyInput
              value={item.amountRaw}
              onChange={(raw) => onChange({ amountRaw: raw })}
              fractionDigits={2}
              ariaLabel={t("expenseItemAmountAria", { n })}
              aria-invalid={invalid || undefined}
              aria-describedby={invalid ? id("amount-error") : undefined}
              className={invalid ? inputCls.replace("border-op-border", "border-danger ring-2 ring-danger/30") : inputCls}
            />
            {invalid && (
              <span id={id("amount-error")} className="block text-[11px] text-danger mt-1">
                {t("expenseItemAmountMissing")}
              </span>
            )}
          </Field>
        </div>
        <div className="col-span-2 sm:col-span-1">
          <Field label={t("poTaxLabel")}>
            <TaxSelect
              id={id("tax")}
              choice={{ ivaPct: item.ivaPct, inc: item.inc }}
              rates={rates}
              variant="field"
              ariaLabel={t("expenseItemTaxAria", { n })}
              onChange={(c) =>
                onChange({
                  ivaPct: c.ivaPct,
                  inc: c.inc,
                  // Al elegir consumo se propone el 8 % de la base (como en compras).
                  ...(c.inc && !item.inc && item.incRaw.trim() === "" ? { incRaw: suggestedIncRaw(item) } : {}),
                  ...(c.ivaPct === 0 ? { ivaPrintedRaw: "" } : {}),
                })
              }
            />
          </Field>
        </div>
        <div className="min-w-0">
          <Field label={t("fieldDiscount")}>
            <div className="flex items-center gap-1">
              {item.discIsPct ? (
                <input
                  type="text"
                  inputMode="decimal"
                  value={item.discRaw}
                  onChange={(e) => onChange({ discRaw: sanitizeDecimalInput(e.target.value) })}
                  placeholder="0"
                  aria-label={t("expenseItemDiscountAria", { n })}
                  className={inputCls + " text-right tabular-nums min-w-0"}
                />
              ) : (
                <MoneyInput
                  value={item.discRaw}
                  onChange={(raw) => onChange({ discRaw: raw })}
                  fractionDigits={2}
                  ariaLabel={t("expenseItemDiscountAria", { n })}
                  className={inputCls + " min-w-0"}
                />
              )}
              <button
                type="button"
                onClick={() => onChange({ discIsPct: !item.discIsPct, discRaw: "" })}
                aria-label={t("discountToggleUnit")}
                title={t("discountToggleUnit")}
                className="shrink-0 min-h-[44px] min-w-[44px] px-2 rounded-lg border border-op-border text-xs font-mono text-op-muted hover:text-op-text"
              >
                {item.discIsPct ? "%" : currency}
              </button>
            </div>
          </Field>
        </div>
        {/* IVA del documento cuando el ítem lleva IVA, e impuesto al consumo
            cuando lo lleva: con «IVA + consumo», los dos. */}
        {item.ivaPct > 0 && (
          <div className="min-w-0">
            <Field label={t("fieldIvaPrinted")}>
              <MoneyInput
                value={item.ivaPrintedRaw}
                onChange={(raw) => onChange({ ivaPrintedRaw: raw })}
                fractionDigits={2}
                placeholder={line && line.ivaCents > 0 && item.ivaPrintedRaw.trim() === "" ? String(line.ivaCents / 100) : undefined}
                ariaLabel={t("expenseItemIvaAria", { n })}
                className={inputCls}
              />
            </Field>
          </div>
        )}
        {item.inc && (
          <div className="min-w-0">
            <Field label={t("fieldInc")}>
              <MoneyInput
                value={item.incRaw}
                onChange={(raw) => onChange({ incRaw: raw })}
                fractionDigits={2}
                ariaLabel={t("expenseItemIncAria", { n })}
                className={inputCls}
              />
            </Field>
          </div>
        )}
      </div>
      {discount > 0 && (
        <p className="text-[11px] text-op-muted tabular-nums">
          {t("expenseItemDiscountApplied", { amount: money(discount) })}
        </p>
      )}

      <div className={centers ? "grid grid-cols-1 gap-3 sm:grid-cols-2" : ""}>
        {accounts.length > 0 && (
          <ComboField label={t("fieldExpenseAccount")} htmlFor={id("account")}>
            <AccountCombobox
              id={id("account")}
              accounts={accounts}
              value={item.accountCode || null}
              onChange={(code) => onAccountPicked(code ?? "")}
              emptyLabel={t("expenseAccountAuto")}
            />
            <button
              type="button"
              onClick={onSuggestAccount}
              disabled={disabled || aiLocked}
              aria-busy={ai?.busy || undefined}
              aria-describedby={ai?.text ? id("account-ai") : undefined}
              className="mp-btn mp-btn--sm mp-btn--secondary mt-1.5"
            >
              {ai?.busy ? t("expenseAccountAiBusy") : t("expenseAccountAiButton")}
            </button>
            <p
              id={id("account-ai")}
              role="status"
              className={`text-xs mt-1 empty:hidden ${ai?.tone === "warn" ? "text-op-warn" : "text-op-text"}`}
            >
              {ai?.text ?? ""}
            </p>
          </ComboField>
        )}
        {centers && (
          <Field label={t("fieldCostCenter")}>
            <select
              value={item.costCenterId}
              onChange={(e) => onChange({ costCenterId: e.target.value })}
              aria-label={t("expenseItemCenterAria", { n })}
              className={inputCls}
            >
              <option value="">{t("noCostCenter")}</option>
              {centers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
              {item.costCenterId !== "" && !centers.some((c) => c.id === item.costCenterId) && missingCenterName && (
                <option value={item.costCenterId}>{missingCenterName}</option>
              )}
            </select>
          </Field>
        )}
      </div>
    </li>
  );
}

/**
 * Totales en vivo de un gasto de varios ítems: subtotal, descuentos, base,
 * IVA por tarifa, consumo, retenciones, total a pagar y costo. Son los del
 * servidor (`expenseLines.ts` + `expenseAmounts`).
 */
export function ExpenseItemsTotals({
  lines,
  amounts,
  currency,
}: {
  lines: readonly ResolvedExpenseLine[];
  amounts: ExpenseAmounts;
  currency: string;
}) {
  const t = useTranslations("opErp");
  const locale = useLocale() as Locale;
  const money = (c: number) => formatMoney(c, { currency, locale, fractionDigits: "auto" });
  const byRate = expenseIvaByRate(lines);
  const row = (label: string, value: string, muted = false, key?: string | number) => (
    <div key={key} className={`flex items-baseline justify-between gap-3 ${muted ? "text-op-muted" : ""}`}>
      <dt className="text-op-muted min-w-0">{label}</dt>
      <dd className="tabular-nums whitespace-nowrap">{value}</dd>
    </div>
  );
  return (
    <dl
      className="rounded-xl border border-op-border bg-op-surface px-3 py-2.5 space-y-1 text-sm"
      aria-live="polite"
      data-testid="expense-items-totals"
    >
      {row(t("expenseSumSubtotal"), money(amounts.subtotalCents))}
      {amounts.discountCents > 0 && row(t("expenseSumDiscount"), `− ${money(amounts.discountCents)}`, true)}
      {row(t("expenseSumBase"), money(amounts.baseCents))}
      {byRate.length === 0
        ? row(t("expenseSumIva"), money(0))
        : byRate.map((g) => row(t("expenseSumIvaPct", { pct: g.pct }), money(g.ivaCents), false, g.pct))}
      {amounts.incCents > 0 && row(t("expenseSumInc"), money(amounts.incCents))}
      {amounts.retentionsCents > 0 && row(t("expenseSumRetentions"), `− ${money(amounts.retentionsCents)}`)}
      <div className="flex items-baseline justify-between gap-3 border-t border-op-border pt-1.5 mt-1">
        <dt className="font-medium">{t("expenseSumPayable")}</dt>
        <dd className="font-semibold tabular-nums whitespace-nowrap" data-testid="expense-items-payable">
          {money(amounts.payableCents)}
        </dd>
      </div>
      <div className="flex items-baseline justify-between gap-3">
        <dt className="text-op-muted">{t("expenseSumCost")}</dt>
        <dd className="tabular-nums text-op-muted whitespace-nowrap">{money(amounts.costCents)}</dd>
      </div>
      <p className="text-[10px] text-op-muted">{t("expenseSumCostHint")}</p>
    </dl>
  );
}
