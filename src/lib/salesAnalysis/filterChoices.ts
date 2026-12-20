import { categorySelection } from "./categorySelection";
import type { Locale } from "@/i18n/config";
import { compareTableIdentity } from "@/lib/tables/sortTables";
import { categoryName, channelLabel, methodLabel, tableName, type Tr } from "./dimLabels";
import { CHANNELS, NO_WAITER, REPORTING_METHODS } from "./filters";
import type { FilterOptions } from "./types";

type Choice = { value: string; label: string; outside?: boolean };

// Dos etiquetas pueden ser equivalentes para el idioma. El id único desempata.
function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function buildFilterChoices(
  options: FilterOptions,
  t: Tr,
  locale: Locale,
  counterMode: boolean,
  categoryIds?: string[],
  productIds: string[] = [],
) {
  const { compare } = new Intl.Collator(locale, { sensitivity: "base", numeric: true });
  const all = { value: "", label: t("all") };
  const alphabetical = (choices: Choice[]) => [
    all, ...choices.sort((a, b) => compare(a.label, b.label) || compareId(a.value, b.value)),
  ];

  const categories = [...options.categories].sort((a, b) =>
    compare(a.parentLabel ?? a.label, b.parentLabel ?? b.label) ||
    compareId(a.parentId ?? a.id, b.parentId ?? b.id) ||
    compare(a.parentLabel ? a.label : "", b.parentLabel ? b.label : "") ||
    compareId(a.id, b.id),
  );
  const { included } = categorySelection(categories, categoryIds);
  // Con categoría, sólo sus productos. Pero un producto ya seleccionado de
  // otra categoría se sigue ofreciendo (marcado `outside`): sin él, el botón
  // diría «Todos» con un filtro activo y no habría cómo quitarlo.
  const selected = new Set(productIds);
  const products = included.size
    ? options.products.filter((p) => included.has(p.categoryId) || selected.has(p.id))
    : options.products;

  return {
    categoria: categories.map((c) => ({ value: c.id, parentId: c.parentId, label: categoryName(c, t) })),
    // El canal «Caja» sólo se ofrece a quien lo usa: con el POS encendido
    // o con alguna venta de caja ya hecha (`options.posChannel`).
    canal: alphabetical(
      CHANNELS.filter((c) => (c !== "caja" || options.posChannel) && (c !== "rappi" || options.rappiChannel)).map((c) => ({
        value: c,
        label: channelLabel(c, t, counterMode),
      })),
    ),
    mesero: alphabetical([
      ...options.waiters.map((w) => ({
        value: w.id,
        label: w.disabled ? t("disabledWaiter", { name: w.name }) : w.name,
      })),
      { value: NO_WAITER, label: t("noWaiter") },
    ]),
    producto: alphabetical(products.map((p) => ({
      value: p.id, label: p.name,
      ...(included.size && !included.has(p.categoryId) ? { outside: true } : {}),
    }))),
    pago: alphabetical(REPORTING_METHODS.filter((m) => m !== "rappi" || options.rappiChannel).map((m) => ({ value: m, label: methodLabel(m, t) }))),
    mesa: [all, ...[...options.tables].sort(compareTableIdentity).map((x) => ({
      value: x.id, label: tableName(x, t),
    }))],
  };
}
