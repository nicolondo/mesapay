"use client";

// El control «Impuesto de compra» del insumo: las mismas opciones que admite
// una línea de compra (sin impuesto, cada tarifa de IVA del país, consumo, y
// las combinaciones) más «Sin definir», que es lo que deja mandar al
// historial de la última compra.
//
// Lo usan la ficha del insumo y la barra de acciones masivas, para que
// «aplicar impuesto a varios» ofrezca exactamente lo mismo que la ficha.

import { useTranslations } from "next-intl";
import {
  encodeLineTax,
  lineTaxOptions,
  type LineTaxChoice,
} from "@/lib/erp/purchaseLineTax";
import { purchaseTaxRates } from "@/lib/erp/purchaseTax";
import {
  INGREDIENT_TAX_UNSET,
  decodeIngredientTax,
  encodeIngredientTax,
} from "@/lib/erp/ingredientTax";

/** «IVA 19%», «IVA 5% + consumo», «Impuesto al consumo», «Sin impuesto». */
export function useLineTaxLabel() {
  const t = useTranslations("opErp");
  return (c: LineTaxChoice) =>
    c.ivaPct > 0
      ? c.inc
        ? t("poTaxIvaInc", { pct: c.ivaPct })
        : t("poTaxIva", { pct: c.ivaPct })
      : c.inc
        ? t("poTaxInc")
        : t("poTaxNone");
}

/**
 * Las tarifas del país (más la ya guardada, si dejó de estar en la lista: una
 * ficha vieja no pierde su impuesto por un cambio de tarifas). El país llega
 * del servidor, que ya lo sabe — no se vuelve a pedir ni parpadea en CO.
 */
export function useIngredientTaxOptions(country: string, current: LineTaxChoice | null): LineTaxChoice[] {
  return lineTaxOptions(purchaseTaxRates(country), current ?? undefined);
}

/**
 * «Elige un impuesto»: lo que muestra el selector de la acción masiva antes
 * de que el operador decida. Es un estado APARTE de `null`, que significa
 * «quitar el impuesto definido»: confundirlos dejaba que una pulsación sin
 * elegir borrara el impuesto propio de toda la selección.
 */
export const BULK_TAX_UNCHOSEN = "unchosen" as const;
export type BulkTaxChoice = LineTaxChoice | null | typeof BULK_TAX_UNCHOSEN;

/** El selector de la acción masiva, con su estado «sin elegir». */
export function BulkTaxPicker({
  country,
  value,
  onChange,
  disabled,
  id,
}: {
  country: string;
  value: BulkTaxChoice;
  onChange: (next: BulkTaxChoice) => void;
  disabled?: boolean;
  id?: string;
}) {
  const t = useTranslations("opErp");
  const label = useLineTaxLabel();
  const options = useIngredientTaxOptions(country, value === BULK_TAX_UNCHOSEN ? null : value);
  return (
    <select
      id={id}
      value={value === BULK_TAX_UNCHOSEN ? BULK_TAX_UNCHOSEN : encodeIngredientTax(value)}
      aria-label={t("insTaxFieldLabel")}
      onChange={(e) =>
        onChange(e.target.value === BULK_TAX_UNCHOSEN ? BULK_TAX_UNCHOSEN : decodeIngredientTax(e.target.value))
      }
      disabled={disabled}
      className="flex-1 min-h-[40px] px-3 rounded-lg border border-op-border bg-op-bg text-sm disabled:opacity-40"
    >
      <option value={BULK_TAX_UNCHOSEN}>{t("bulkTaxChoose")}</option>
      {options.map((c) => (
        <option key={encodeLineTax(c)} value={encodeLineTax(c)}>
          {label(c)}
        </option>
      ))}
      {/* Quitar es una acción explícita, al final y con su propio nombre. */}
      <option value={INGREDIENT_TAX_UNSET}>{t("bulkTaxClear")}</option>
    </select>
  );
}

export function IngredientTaxPicker({
  id,
  country,
  value,
  onChange,
  disabled,
  className,
  unsetLabel,
  ariaLabel,
}: {
  id?: string;
  /** País del comercio: decide las tarifas de IVA que se ofrecen. */
  country: string;
  /** null = sin definir. */
  value: LineTaxChoice | null;
  onChange: (next: LineTaxChoice | null) => void;
  disabled?: boolean;
  className?: string;
  /** Texto de «Sin definir» (la ficha lo explica; la barra masiva lo acorta). */
  unsetLabel?: string;
  ariaLabel?: string;
}) {
  const t = useTranslations("opErp");
  const label = useLineTaxLabel();
  const options = useIngredientTaxOptions(country, value);
  return (
    <select
      id={id}
      value={encodeIngredientTax(value)}
      aria-label={ariaLabel}
      onChange={(e) => onChange(decodeIngredientTax(e.target.value))}
      disabled={disabled}
      className={
        className ??
        "w-full min-h-[44px] px-3 rounded-lg border border-op-border bg-op-bg text-sm disabled:opacity-40"
      }
    >
      <option value={INGREDIENT_TAX_UNSET}>{unsetLabel ?? t("insTaxFieldUnset")}</option>
      {options.map((c) => (
        <option key={encodeLineTax(c)} value={encodeLineTax(c)}>
          {label(c)}
        </option>
      ))}
    </select>
  );
}
