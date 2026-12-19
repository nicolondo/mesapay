import Link from "next/link";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { db } from "@/lib/db";
import { getActiveRestaurantId } from "@/lib/activeRestaurant";
import { getCurrencyForCountry } from "@/lib/billing/countries";
import { isModuleEnabled, type ModuleSlug } from "@/lib/modules";
import { loadIngredientCostViews } from "@/lib/erp/recipeData";
import { deletableIngredientIds } from "@/lib/erp/ingredientDeletion";
import { lastPurchaseTaxByIngredient } from "@/lib/erp/ingredientPurchaseTaxHistory";
import { InsumosClient } from "./InsumosClient";

export const dynamic = "force-dynamic";

// El catálogo de insumos es la base de los tres módulos del track A:
// basta con tener UNO activo para gestionarlo (mismo gate que la API).
const GATE: ModuleSlug[] = ["inventory", "purchasing", "recipes"];

/**
 * Catálogo de insumos (materias primas) del comercio — ERP Fase A0.
 * Solo visible con algún módulo del track A activado; con todo apagado
 * la página no existe (notFound) y la card en settings tampoco aparece.
 */
export default async function InsumosSettingsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const t = await getTranslations("opErp");
  const tSettings = await getTranslations("opSettings");
  const restaurantId = await getActiveRestaurantId();
  if (!restaurantId) {
    return <div className="p-6">{tSettings("noRestaurant")}</div>;
  }

  const tenant = await db.restaurant.findUnique({
    where: { id: restaurantId },
    select: { enabledModules: true, country: true },
  });
  if (!tenant || !GATE.some((m) => isModuleEnabled(tenant.enabledModules, m))) {
    notFound();
  }

  // La importación con IA siembra inventario valorado → solo tiene sentido
  // (y la API solo la permite) con el módulo `inventory` activo. Con
  // Compras/Recetas pero sin Inventario, la página existe pero sin el botón.
  const canImport = isModuleEnabled(tenant.enabledModules, "inventory");
  // Moneda = país del comercio (regla idioma ≠ moneda de @/lib/format).
  const currency = await getCurrencyForCountry(tenant.country);

  const { editar } = await searchParams;
  const [ingredients, costs, deletableIds, historyTax] = await Promise.all([db.ingredient.findMany({
    where: { restaurantId },
    orderBy: [{ active: "desc" }, { name: "asc" }],
    select: {
      id: true,
      name: true,
      category: true,
      measureKind: true,
      sku: true,
      barcode: true,
      // Todos los códigos: el buscador encuentra el insumo por cualquiera.
      barcodes: { where: { restaurantId }, select: { barcode: true }, orderBy: { barcode: "asc" } },
      notes: true,
      active: true,
      trackInventory: true,
      referencePriceCents: true,
      stockLevel: { select: { qtyBase: true, totalValueCents: true } },
      // A4 — punto de reorden editable en el sheet.
      reorderPointBase: true,
      reorderQtyBase: true,
      // Impuesto de compra por defecto (la columna «Impuesto» y su filtro).
      purchaseTaxIvaPct: true,
      purchaseTaxInc: true,
      _count: { select: { supplierItems: true } },
    },
  }), loadIngredientCostViews(restaurantId),
    // Cuáles se pueden eliminar del todo (sin movimientos ni usos): pinta
    // «Eliminar» y el filtro «Sin movimientos». La API vuelve a revisar.
    deletableIngredientIds(db, restaurantId),
    // Con qué impuesto se compró cada uno la última vez: es lo que la columna
    // «Impuesto» muestra atenuado mientras el insumo no tenga el suyo.
    lastPurchaseTaxByIngredient(db, restaurantId)]);
  const editId = typeof editar === "string" && !ingredients.some((i) => i.id === editar)
    ? (await db.ingredient.findFirst({
      where: { restaurantId, mergeHistory: { array_contains: [{ sourceId: editar }] } }, select: { id: true },
    }))?.id : editar;
  const initial = ingredients.map(ingredient => ({
    ...ingredient,
    ...(costs.get(ingredient.id) ?? { costPerBase: null, costSource: null, purchaseCost: null }),
  }));

  return (
    // La tabla densa necesita ancho desde 768 px; en celular sigue angosta.
    <div className="p-6 max-w-3xl md:max-w-[1600px] mx-auto w-full">
      <Link
        href="/operator/settings"
        className="font-mono text-[11px] tracking-[0.14em] uppercase text-op-muted hover:text-ink"
      >
        {tSettings("backToSettings")}
      </Link>
      {/* Cabecera compacta: el título y la introducción no pueden costarle
          filas a la lista. Los botones suben a su lado desde 768 px. */}
      <div className="font-display text-3xl mt-1 leading-tight">
        {t("insumosTitle")}
      </div>
      <p className="text-sm text-op-muted mb-3">{t("insumosIntro")}</p>

      <InsumosClient
        initial={initial}
        currency={currency}
        country={tenant.country ?? "CO"}
        historyTax={Object.fromEntries(historyTax)}
        canImport={canImport}
        // «Movimientos» de cada insumo lee el libro de Inventario (su API exige el módulo).
        canSeeMovements={canImport}
        // «Editar insumo» desde el menú ⋯ de Inventario abre su ficha.
        initialEditId={typeof editId === "string" ? editId : null}
        deletableIds={deletableIds}
      />
    </div>
  );
}
