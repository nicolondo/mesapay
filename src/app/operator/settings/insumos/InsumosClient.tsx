"use client";

import { InventoryTrackingField } from "@/components/InventoryTrackingField";
import { MoneyInput } from "@/components/MoneyInput";
import { formatMoney } from "@/lib/format";
import type { Locale } from "@/i18n/config";
import { parseReferencePriceInput, referencePriceUnit, REFERENCE_PRICE_QTY_BASE } from "@/lib/erp/ingredientPrice";
import { useCallback, useMemo, useRef, useState } from "react";
import { sanitizeDecimalInput } from "@/lib/decimalInput";
import { useLocale, useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import {
  BASE_UNIT_SYMBOL,
  DEFAULT_INPUT_UNIT,
  DISPLAY_UNITS,
  MEASURE_KINDS,
  toBaseQty,
  type MeasureKind,
} from "@/lib/erp/units";
import { BARCODE_MAX_LENGTH, normalizeBarcode, type IngredientBarcodeUpdate } from "@/lib/erp/barcode";
import { barcodeTakenOwner, moveIngredientBarcode, type BarcodeOwnerRef } from "@/app/operator/inventario/barcodeApi";
import { ingredientMatchesSearch } from "@/lib/erp/ingredientSearch";
import { ImportInsumosSheet } from "./ImportInsumosSheet";
import { StockResetConfirmation } from "./StockResetConfirmation";
import type { StockResetSnapshot } from "@/lib/erp/stockTracking";
import { IngredientCostSummary } from "./IngredientCostSummary";
import { IngredientDeleteDialog } from "@/components/IngredientDeleteDialog";
import { skippedIngredientsText, type BulkDeleteResult } from "@/lib/erp/ingredientDeletionText";
import { BulkDeleteIngredientsDialog } from "./BulkDeleteIngredientsDialog";
import { IngredientDeletePanel } from "./IngredientDeletePanel";
import {
  scrollDialogBodyScroll,
  scrollDialogScrollPadOp,
  scrollDialogStickyHeaderOp,
} from "@/components/ui/scrollDialogStickyHeader";
import { IngredientMergeDialog } from "./IngredientMergeDialog";
import { IngredientMovementsPanel } from "./IngredientMovementsPanel";
import { InsumosTable } from "./InsumosTable";
import { InsumosCards } from "./InsumosCards";
import { BulkTaxPicker, BULK_TAX_UNCHOSEN, IngredientTaxPicker, useLineTaxLabel, type BulkTaxChoice } from "./IngredientTaxPicker";
import type { Ingredient } from "./types";
import type { LineTaxChoice } from "@/lib/erp/purchaseLineTax";
import {
  INGREDIENT_TAX_ALL,
  INGREDIENT_TAX_UNSET,
  decodeIngredientTax,
  effectiveIngredientTax,
  ingredientTax,
  ingredientTaxFilterValues,
  matchesIngredientTaxFilter,
  type EffectiveIngredientTax,
} from "@/lib/erp/ingredientTax";
import {
  DEFAULT_INGREDIENT_SORT,
  ingredientsCsv,
  nextIngredientSort,
  sortIngredientRows,
  type IngredientSort,
  type IngredientSortColumn,
  type IngredientTableRow,
} from "@/lib/erp/ingredientTable";
import { applyRangeSelection, selectedOutsideCount } from "@/lib/rangeSelection";
import { BulkPartialError, splitBulkIds } from "@/lib/erp/bulkBatches";
import { useMediaQuery } from "@/app/operator/compras/oc/useMediaQuery";
import { parseSimilarCandidates, SimilarIngredientsNotice } from "@/app/operator/compras/SimilarIngredientsNotice";
import type { IngredientCandidate } from "@/lib/erp/ingredientCandidates";

/**
 * Desde 1024 px la lista es una tabla densa; abajo, tarjetas. Entre 768 y
 * 1023 px, con el menú lateral, a la tabla le quedan ~455–710 px y pide ~530:
 * se desplazaba de lado y dejaba las acciones fuera de la vista.
 */
const TABLE_QUERY = "(min-width: 1024px)";

// Clave i18n por dimensión — resuelta con t() al render para que el
// label quede trilingüe (el measureKind es el valor de la capa lógica).
const DIM_LABEL_KEYS: Record<MeasureKind, string> = {
  mass: "dimMass",
  volume: "dimVolume",
  count: "dimCount",
};

/** "g/kg", "ml/L", "un" — símbolos de unidad, iguales en es/en/pt. */
function unitSymbols(kind: MeasureKind): string {
  return DISPLAY_UNITS[kind].map((u) => u.symbol).join("/");
}

/** Ej.: "Peso (g)" — label traducido + símbolo de la unidad base. */
function dimLabel(t: (k: string) => string, kind: MeasureKind): string {
  return `${t(DIM_LABEL_KEYS[kind])} (${BASE_UNIT_SYMBOL[kind]})`;
}

// Entrada de cantidad en unidades display (raw digitado + unidad elegida).
type QtyEntry = { raw: string; unit: string };

/** 2500 g → { raw: "2.5", unit: "kg" } — para precargar inputs de cantidad. */
function baseToQtyEntry(
  base: number | null,
  kind: MeasureKind,
): QtyEntry {
  if (base == null) return { raw: "", unit: DEFAULT_INPUT_UNIT[kind] };
  const units = DISPLAY_UNITS[kind];
  const big = units[units.length - 1];
  if (big.factor > 1 && base >= big.factor) {
    return { raw: String(base / big.factor), unit: big.symbol };
  }
  // units[0].factor: 1 para g/ml, 1000 para count "un" (base milesimal).
  return { raw: String(base / units[0].factor), unit: units[0].symbol };
}

/**
 * Parsea una cantidad opcional de reorden: vacío = null (sin aviso);
 * inválida (precisión de toBaseQty, ≤ 0, etc.) = "invalid".
 */
function parseOptionalQty(
  entry: QtyEntry,
  kind: MeasureKind,
): number | null | "invalid" {
  const s = entry.raw.trim();
  if (s === "") return null;
  const n = Number(s.replace(",", "."));
  return toBaseQty(n, kind, entry.unit) ?? "invalid";
}

/** El insumo visto por la tabla (lo que hace falta para ordenar y exportar). */
function tableRow(i: Ingredient, tax: EffectiveIngredientTax | null): IngredientTableRow {
  return {
    id: i.id,
    name: i.name,
    category: i.category,
    measureKind: i.measureKind,
    active: i.active,
    trackInventory: i.trackInventory,
    sku: i.sku,
    barcode: i.barcode,
    costPerBase: i.costPerBase ?? null,
    suppliers: i._count.supplierItems,
    tax,
  };
}

type ActiveFilter = "active" | "inactive" | "all";
type SheetState = { mode: "create" } | { mode: "edit"; item: Ingredient };

export function InsumosClient({
  initial,
  currency,
  country,
  historyTax = {},
  canImport,
  canSeeMovements = false,
  initialEditId = null,
  deletableIds = [],
}: {
  initial: Ingredient[];
  currency: string;
  /** País del comercio: decide las tarifas de IVA que se ofrecen. */
  country: string;
  /** Impuesto de la ÚLTIMA compra por insumo (lo que se muestra atenuado). */
  historyTax?: Record<string, LineTaxChoice>;
  canImport: boolean;
  /** Con el módulo Inventario: cada insumo ofrece «Movimientos» (su kardex). */
  canSeeMovements?: boolean;
  /** `?editar=<id>`: abre la ficha de ese insumo al entrar. */
  initialEditId?: string | null;
  /** Insumos que hoy se pueden eliminar del todo (la regla es del server). */
  deletableIds?: string[];
}) {
  const t = useTranslations("opErp");
  const locale = useLocale() as Locale;
  const router = useRouter();
  const [items, setItems] = useState<Ingredient[]>(initial);
  const [q, setQ] = useState("");
  const [cat, setCat] = useState<string>("all");
  const [activeFilter, setActiveFilter] = useState<ActiveFilter>("active");
  const [sheet, setSheet] = useState<SheetState | null>(() => {
    const item = initialEditId ? initial.find((i) => i.id === initialEditId) : undefined;
    return item ? { mode: "edit", item } : null;
  });
  const [importing, setImporting] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const toggling = useRef(false);
  const [rowError, setRowError] = useState<string | null>(null);
  const [archiveNotice, setArchiveNotice] = useState<string | null>(null);
  // Selección múltiple + acciones masivas (cambiar categoría / dimensión).
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkMode, setBulkMode] = useState<"category" | "measureKind" | "tax" | null>(
    null,
  );
  const [bulkCategory, setBulkCategory] = useState("");
  const [bulkMeasure, setBulkMeasure] = useState<MeasureKind>("mass");
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkNote, setBulkNote] = useState<string | null>(null);
  // Dentro de "cambiar categoría": mover los seleccionados a otra, o renombrar
  // una categoría (afecta a todos sus insumos, no a la selección).
  const [catAction, setCatAction] = useState<"move" | "rename">("move");
  const [renameFrom, setRenameFrom] = useState("");
  const [renameTo, setRenameTo] = useState("");
  // Eliminar del todo: solo los que no tienen movimientos ni están en uso.
  // El conjunto viene del server y es una pista para pintar el botón y el
  // filtro; al eliminar, el server vuelve a revisar.
  const [deletable, setDeletable] = useState<Set<string>>(() => new Set(deletableIds));
  const [onlyDeletable, setOnlyDeletable] = useState(false);
  const [deleting, setDeleting] = useState<Ingredient | null>(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  // Filtro de impuesto (por el valor EFECTIVO), orden de la tabla, fila con
  // el detalle del costo abierto y ancla de la selección por rango.
  const [taxFilter, setTaxFilter] = useState<string>(INGREDIENT_TAX_ALL);
  const [sort, setSort] = useState<IngredientSort>(DEFAULT_INGREDIENT_SORT);
  const [expanded, setExpanded] = useState<string | null>(null);
  // Panel «Movimientos» abierto (sobre la lista o sobre la ficha).
  // Refresh server-derived costs, barcodes and deletion rules after a
  // merge without remounting the list (which would close a newly opened ledger).
  const [beforeMerge, setBeforeMerge] = useState<Ingredient[] | null>(null);
  if (beforeMerge && beforeMerge !== initial) {
    setBeforeMerge(null);
    setItems(initial);
    setDeletable(new Set(deletableIds));
  }
  const [merging, setMerging] = useState<Ingredient | null>(null);
  const [movementsOf, setMovementsOf] = useState<Ingredient | null>(null);
  // Botón que lo abrió: el foco vuelve ahí al cerrar (Safari no enfoca un botón al tocarlo).
  const movementsOpener = useRef<HTMLElement | null>(null);
  const openMovements = (ingredient: Ingredient, opener: HTMLElement) => {
    movementsOpener.current = opener;
    setMovementsOf(ingredient);
  };
  const closeMovements = () => {
    setMovementsOf(null);
    const opener = movementsOpener.current;
    requestAnimationFrame(() => { if (opener?.isConnected) opener.focus({ preventScroll: true }); });
  };
  const anchor = useRef<string | null>(null);
  // D: «Elige un impuesto» es un estado propio, distinto de «Quitar el
  // impuesto definido». Se reinicia cada vez que se abre el panel y el botón
  // no se habilita hasta elegir, para que pulsar sin querer no borre el
  // impuesto de toda la selección.
  const [bulkTax, setBulkTax] = useState<BulkTaxChoice>(BULK_TAX_UNCHOSEN);
  const table = useMediaQuery(TABLE_QUERY);
  const taxLabel = useLineTaxLabel();

  /** El impuesto que se ve: el del insumo, o el de su última compra. */
  const taxOf = useCallback(
    (i: Ingredient): EffectiveIngredientTax | null => effectiveIngredientTax(i, historyTax[i.id] ?? null),
    [historyTax],
  );

  // Categorías existentes del comercio (sin taxonomía impuesta): alimentan
  // el filtro y el datalist del formulario.
  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const i of items) if (i.category) set.add(i.category);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [items]);

  const scoped = useMemo(() => {
    return items.filter((i) => {
      if (activeFilter === "active" && !i.active) return false;
      if (activeFilter === "inactive" && i.active) return false;
      if (cat !== "all" && i.category !== cat) return false;
      // El impuesto EFECTIVO: el del insumo o el de su última compra.
      if (!matchesIngredientTaxFilter(taxOf(i), taxFilter)) return false;
      // Nombre, categoría, SKU o cualquiera de sus códigos de barras.
      return ingredientMatchesSearch(i, q);
    });
  }, [items, q, cat, activeFilter, taxFilter, taxOf]);
  // «Sin movimientos»: los que se pueden eliminar, dentro de lo ya filtrado.
  const deletableScoped = useMemo(() => scoped.filter((i) => deletable.has(i.id)), [scoped, deletable]);
  // Lo que se ve, ya ordenado por la columna elegida: es el MISMO orden que
  // usa el rango con Shift y el CSV, así «del primero al último» significa
  // siempre lo que se está viendo.
  const filtered = useMemo(() => {
    const base = onlyDeletable ? deletableScoped : scoped;
    const byId = new Map(base.map((i) => [i.id, i]));
    return sortIngredientRows(base.map((i) => tableRow(i, taxOf(i))), sort)
      .map((r) => byId.get(r.id))
      .filter((i): i is Ingredient => i != null);
  }, [onlyDeletable, deletableScoped, scoped, sort, taxOf]);

  /** Las opciones del filtro: solo los impuestos que de verdad hay. */
  const taxFilterValues = useMemo(
    () => ingredientTaxFilterValues(items.map((i) => ({ ...i, historyTax: historyTax[i.id] ?? null }))),
    [items, historyTax],
  );

  // Al cerrar la ficha abierta por `?editar=`, el parámetro sale de la URL
  // (recargar no la vuelve a abrir) sin navegar ni mover el scroll.
  function closeSheet() {
    setSheet(null);
    const url = new URL(window.location.href);
    if (url.searchParams.has("editar")) {
      url.searchParams.delete("editar");
      window.history.replaceState(null, "", url);
    }
  }

  function upsert(saved: Ingredient) {
    setItems((prev) => {
      const exists = prev.some((x) => x.id === saved.id);
      const next = exists
        ? prev.map((x) => (x.id === saved.id ? saved : x))
        : [...prev, saved];
      // Mismo orden que el server: activos primero, luego alfabético.
      return next.sort(
        (a, b) =>
          Number(b.active) - Number(a.active) || a.name.localeCompare(b.name),
      );
    });
  }

  async function toggleActive(item: Ingredient) {
    if (toggling.current || bulkBusy) return;
    toggling.current = true;
    setTogglingId(item.id);
    setRowError(null);
    setArchiveNotice(null);
    try {
      const r = await fetch(`/api/operator/ingredients/${item.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ active: !item.active }),
      });
      if (!r.ok) throw new Error("archive_failed");
      const j = await r.json();
      if (j.ingredient?.id !== item.id || j.ingredient.active !== !item.active) {
        throw new Error("invalid_archive_response");
      }
      // El PATCH no incluye _count — se preserva el del row local.
      upsert({ ...item, ...j.ingredient, _count: item._count });
      setSelected((prev) => new Set([...prev].filter((id) => id !== item.id)));
      setBulkMode(null);
      setBulkNote(null);
      setArchiveNotice(t(item.active ? "ingredientArchivedNotice" : "ingredientRestoredNotice", { name: item.name }));
    } catch {
      setRowError(t("errSaveFailed"));
    } finally {
      toggling.current = false;
      setTogglingId(null);
    }
  }

  /** Saca de la pantalla los insumos que ya no existen. */
  function removeItems(ids: string[]) {
    const gone = new Set(ids);
    setItems((prev) => prev.filter((i) => !gone.has(i.id)));
    setSelected((prev) => new Set([...prev].filter((id) => !gone.has(id))));
    setDeletable((prev) => new Set([...prev].filter((id) => !gone.has(id))));
    if (sheet?.mode === "edit" && gone.has(sheet.item.id)) closeSheet();
  }

  function handleDeleted(ingredient: { id: string; name: string }, how: "deleted" | "gone") {
    setDeleting(null);
    removeItems([ingredient.id]);
    setRowError(null);
    setBulkNote(null);
    // «gone»: alguien más ya lo había eliminado; el diálogo ya lo dijo.
    setArchiveNotice(how === "deleted" ? t("ingredientDeletedNotice", { name: ingredient.name }) : null);
  }

  function handleBulkDeleted(result: BulkDeleteResult) {
    setBulkDeleting(false);
    removeItems(result.deleted.map((row) => row.id));
    // Lo que el server dijo que no se puede deja de ofrecerse como eliminable.
    const blocked = new Set(result.skipped.map((row) => row.id));
    if (blocked.size > 0) setDeletable((prev) => new Set([...prev].filter((id) => !blocked.has(id))));
    setBulkMode(null);
    setBulkNote(null);
    const failed = result.failed.length > 0 ? t("ingredientsDeleteFailedSome", { count: result.failed.length }) : null;
    if (result.skipped.length === 0) {
      setArchiveNotice(result.deleted.length > 0 ? t("ingredientsDeletedNotice", { count: result.deleted.length }) : null);
      setRowError(failed ?? (result.deleted.length === 0 ? t("deleteIngredientFailed") : null));
      return;
    }
    const summary = t("ingredientsDeletedSkipped", {
      deleted: result.deleted.length,
      skipped: result.skipped.length,
      details: skippedIngredientsText(t, locale, result.skipped),
    });
    // Con algo eliminado es un aviso; si no se eliminó nada, es un error.
    setArchiveNotice(result.deleted.length > 0 ? summary : null);
    setRowError(result.deleted.length > 0 ? failed : [summary, failed].filter(Boolean).join(" "));
  }

  // ── Selección múltiple ──
  const filteredIds = useMemo(() => filtered.map((i) => i.id), [filtered]);
  const allFilteredSelected =
    filteredIds.length > 0 && filteredIds.every((id) => selected.has(id));

  /**
   * Marcar una casilla. Con Shift, aplica a TODO el tramo desde la última
   * marcada, en el orden visible. La selección se conserva al ordenar o
   * cambiar de filtro: lo que queda fuera se cuenta aparte, no se pierde.
   */
  function toggleSelect(id: string, shift = false) {
    setBulkNote(null);
    // El ancla se mueve ACÁ, no dentro del actualizador: React puede llamarlo
    // dos veces y la segunda vez ya vería el ancla nueva, con lo que el tramo
    // se reduciría a una sola fila.
    const from = anchor.current;
    anchor.current = id;
    setSelected((prev) => applyRangeSelection(prev, filteredIds, id, from, shift).selected as Set<string>);
  }

  /** Marca/desmarca TODOS los visibles (respeta el filtro de categoría). */
  function toggleSelectAllFiltered() {
    setBulkNote(null);
    setSelected((prev) => {
      const next = new Set(prev);
      if (filteredIds.every((id) => next.has(id))) {
        filteredIds.forEach((id) => next.delete(id));
      } else {
        filteredIds.forEach((id) => next.add(id));
      }
      return next;
    });
  }

  function clearSelection() {
    setSelected(new Set());
    anchor.current = null;
    setBulkMode(null);
    setBulkNote(null);
  }

  /** Seleccionados que el filtro actual deja fuera (se avisa, no se pierden). */
  const outside = selectedOutsideCount(selected, filteredIds);

  async function applyBulk() {
    if (!bulkMode) return;
    const isRename = bulkMode === "category" && catAction === "rename";
    const ids = [...selected];
    // Renombrar no depende de la selección; el resto sí necesita insumos.
    if (!isRename && ids.length === 0) return;
    if (isRename && (!renameFrom || !renameTo.trim())) return;
    setBulkBusy(true);
    setRowError(null);
    setBulkNote(null);
    const body = isRename
      ? { action: "renameCategory", from: renameFrom, to: renameTo.trim() }
      : bulkMode === "category"
        ? { action: "category", ids, category: bulkCategory.trim() || null }
        : { action: "measureKind", ids, measureKind: bulkMeasure };
    const r = await fetch("/api/operator/ingredients/bulk", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    setBulkBusy(false);
    if (!r.ok) {
      setRowError(t("errSaveFailed"));
      return;
    }
    const j = (await r.json()) as {
      updated: number;
      skipped: number;
      changedIds: string[];
    };
    const changed = new Set(j.changedIds);
    const newTo = renameTo.trim();
    setItems((prev) =>
      prev.map((it) => {
        if (!changed.has(it.id)) return it;
        if (isRename) return { ...it, category: newTo };
        return bulkMode === "category"
          ? { ...it, category: bulkCategory.trim() || null }
          : { ...it, measureKind: bulkMeasure, referencePriceCents: it.measureKind === bulkMeasure ? it.referencePriceCents : null };
      }),
    );
    setSelected(new Set());
    setBulkMode(null);
    setBulkCategory("");
    setCatAction("move");
    setRenameFrom("");
    setRenameTo("");
    // Aviso si algunos no se pudieron cambiar (dimensión bloqueada por refs).
    setBulkNote(
      j.skipped > 0 ? t("bulkSkippedMeasure", { count: j.skipped }) : null,
    );
  }

  /**
   * Manda una acción masiva en lotes de como mucho `BULK_MAX_IDS` y suma lo
   * que de verdad cambió. Con una selección mayor, antes se mandaba una sola
   * petición y el API la rechazaba con un error genérico.
   */
  /**
   * Manda una acción masiva en lotes de como mucho `BULK_MAX_IDS`.
   *
   * Cada lote CONFIRMADO se aplica a la pantalla en cuanto responde, así que
   * si uno falla a mitad lo ya hecho queda a la vista y el aviso dice cuántos
   * alcanzaron a cambiar. Antes, un 503 en el segundo lote dejaba los 1.000
   * primeros cambiados en la base pero con el valor viejo en la lista.
   */
  async function postBulk(
    ids: string[],
    body: Record<string, unknown>,
    applyBatch: (changedIds: string[]) => void,
  ) {
    let updated = 0;
    const batches = splitBulkIds(ids);
    for (const batch of batches) {
      let j: { updated: number; changedIds: string[] };
      try {
        const r = await fetch("/api/operator/ingredients/bulk", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...body, ids: batch }),
        });
        if (!r.ok) throw new Error("bulk_failed");
        j = (await r.json()) as { updated: number; changedIds: string[] };
      } catch (error) {
        // Lo confirmado hasta aquí ya está en pantalla; se informa el avance.
        throw new BulkPartialError(updated, error);
      }
      updated += j.updated;
      applyBatch(j.changedIds);
    }
    return { updated };
  }

  /** El aviso de un fallo a mitad: dice cuántos sí se aplicaron. */
  function bulkErrorText(error: unknown): string {
    return error instanceof BulkPartialError && error.applied > 0
      ? t("bulkPartialFailed", { count: error.applied })
      : t("errSaveFailed");
  }

  /** Aplica el impuesto elegido a TODA la selección, visible o no. */
  async function applyBulkTax() {
    const ids = [...selected];
    // Sin elección no se toca nada: «Elige un impuesto» no es «quitar».
    if (ids.length === 0 || bulkTax === BULK_TAX_UNCHOSEN) return;
    const choice = bulkTax;
    setBulkBusy(true);
    setRowError(null);
    setBulkNote(null);
    const applyBatch = (changedIds: string[]) => {
      const changed = new Set(changedIds);
      setItems((prev) =>
        prev.map((it) =>
          changed.has(it.id)
            ? { ...it, purchaseTaxIvaPct: choice ? choice.ivaPct : null, purchaseTaxInc: choice?.inc ?? false }
            : it,
        ),
      );
    };
    try {
      const { updated } = await postBulk(ids, {
        action: "tax",
        purchaseTaxIvaPct: choice ? choice.ivaPct : null,
        purchaseTaxInc: choice?.inc ?? false,
      }, applyBatch);
      setSelected(new Set());
      anchor.current = null;
      setBulkMode(null);
      setArchiveNotice(t("bulkTaxDone", { count: updated }));
    } catch (error) {
      setRowError(bulkErrorText(error));
    } finally {
      setBulkBusy(false);
    }
  }

  /** Archiva o recupera la selección. Lo que ya estaba así no cuenta. */
  async function applyBulkActive(active: boolean) {
    const ids = [...selected];
    if (ids.length === 0) return;
    setBulkBusy(true);
    setRowError(null);
    setBulkNote(null);
    try {
      const { updated } = await postBulk(ids, { action: "active", active }, (changedIds) => {
        const changed = new Set(changedIds);
        setItems((prev) =>
          prev
            .map((it) => (changed.has(it.id) ? { ...it, active } : it))
            // Mismo orden que el server: activos primero, luego alfabético.
            .sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name)),
        );
      });
      setSelected(new Set());
      anchor.current = null;
      setBulkMode(null);
      setArchiveNotice(t(active ? "bulkRestoreDone" : "bulkArchiveDone", { count: updated }));
    } catch (error) {
      setRowError(bulkErrorText(error));
    } finally {
      setBulkBusy(false);
    }
  }

  /**
   * CSV de la selección, con las columnas de la tabla y en el orden que se
   * está viendo. Se arma en el navegador: no hay nada que pedirle al server.
   */
  function exportSelection() {
    // TODOS los seleccionados, también los que el filtro oculta: el archivo
    // tiene que coincidir con el contador de la barra. Se ordena con el
    // criterio actual de la tabla para que el orden sea el que se ve.
    const chosen = sortIngredientRows(
      items.filter((i) => selected.has(i.id)).map((i) => tableRow(i, taxOf(i))),
      sort,
    );
    if (chosen.length === 0) return;
    const csv = ingredientsCsv(
      chosen,
      {
        headers: [
          t("insColName"), t("fieldSku"), t("insColCategory"), t("insColMeasure"),
          t("insTaxColumn"), t("insColCost"), t("insColSuppliers"), t("insColStatus"),
        ],
        measure: (row) => dimLabel(t, row.measureKind),
        tax: (row) => (row.tax ? taxLabel(row.tax.choice) : t("insTaxUnset")),
        status: (row) =>
          [
            row.active ? t("insStatusActive") : t("ingredientArchivedBadge"),
            ...(row.trackInventory ? [] : [t("nonInventoriable")]),
          ].join(" · "),
      },
    );
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${t("bulkExportFile")}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="space-y-2">
      {/* Crear + importar con IA + búsqueda + filtros. Desde 768 px el
          buscador comparte fila con los botones: cada fila de cabecera que
          se ahorra es una fila de insumo que se gana. Si con el menú lateral
          no cabe (tableta), baja a su propia línea en vez de salirse. */}
      <div className="flex flex-col md:flex-row md:flex-wrap gap-2">
        <input
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={t("insumosSearchPlaceholder")}
          aria-label={t("insumosSearchPlaceholder")}
          className="md:order-last flex-1 min-w-0 md:min-w-[14rem] min-h-[44px] px-4 rounded-full border border-op-border bg-op-surface text-sm focus:outline-none focus:border-op-text/40"
        />
        <div className="flex gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setSheet({ mode: "create" })}
            className="flex-1 md:flex-none mp-btn mp-btn--primary"
          >
            {t("newIngredient")}
          </button>
          {canImport && (
            <button
              type="button"
              onClick={() => setImporting(true)}
              className="flex-1 md:flex-none mp-btn mp-btn--secondary"
            >
              <span aria-hidden>{"✨"}</span>
              {t("impInvButton")}
            </button>
          )}
        </div>
      </div>

      <div className="space-y-2">
        <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-row sm:flex-wrap sm:items-center">
          <select
            value={cat}
            onChange={(e) => setCat(e.target.value)}
            className="w-full min-w-0 sm:flex-1 sm:min-w-[7rem] sm:max-w-[220px] min-h-[44px] px-2.5 sm:px-3 rounded-full border border-op-border bg-op-surface text-[13px] sm:text-sm"
          >
            <option value="all">{t("allCategories")}</option>
            {categories.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          {/* Filtro de impuesto: por el valor EFECTIVO (el del insumo o el de
              su última compra). Solo aparece si hay más de un valor que
              filtrar — con un catálogo sin impuestos no estorba. */}
          {taxFilterValues.length > 1 && (
            <select
              value={taxFilter}
              onChange={(e) => {
                setTaxFilter(e.target.value);
                setBulkNote(null);
              }}
              aria-label={t("insTaxFilterLabel")}
              className="w-full min-w-0 sm:flex-1 sm:min-w-[7rem] sm:max-w-[220px] min-h-[44px] px-2.5 sm:px-3 rounded-full border border-op-border bg-op-surface text-[13px] sm:text-sm"
            >
              <option value={INGREDIENT_TAX_ALL}>{t("insTaxFilterAll")}</option>
              {taxFilterValues.map((value) => (
                <option key={value} value={value}>
                  {value === INGREDIENT_TAX_UNSET
                    ? t("insTaxUnset")
                    : taxLabel(decodeIngredientTax(value) ?? { ivaPct: 0, inc: false })}
                </option>
              ))}
            </select>
          )}
          <div className="mp-seg col-span-2 sm:col-auto sm:shrink-0" role="tablist">
            {(
              [
                ["active", t("filterActive")],
                ["inactive", t("filterArchivedIngredients")],
                ["all", t("filterAll")],
              ] as [ActiveFilter, string][]
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={activeFilter === value}
                onClick={() => {
                  setActiveFilter(value);
                  clearSelection();
                }}
                className="mp-seg__i"
              >
                {label}
              </button>
            ))}
          </div>
          {/* Los que se pueden eliminar del todo, dentro de lo ya filtrado. */}
          {(deletable.size > 0 || onlyDeletable) && (
            <button
              type="button"
              onClick={() => setOnlyDeletable((on) => !on)}
              aria-pressed={onlyDeletable}
              title={t("noMovementsHint")}
              className="mp-chip col-span-2 justify-center sm:col-auto sm:justify-start sm:shrink-0"
            >
              {t("filterNoMovements")}
              <span className="mp-chip__count">{deletableScoped.length}</span>
            </button>
          )}
        </div>
      </div>

      {rowError && <div role="alert" className="text-xs text-danger">{rowError}</div>}
      {archiveNotice && <div role="status" className="text-xs text-ok">{archiveNotice}</div>}

      {/* Barra de acciones masivas (aparece al seleccionar) */}
      {selected.size > 0 && (
        <div
          role="region"
          aria-live="polite"
          aria-label={t("bulkSelectedCount", { count: selected.size })}
          // Fondo OPACO del tema: pegada arriba, con `bg-terracotta/5` se leía
          // el texto de las filas entre los botones.
          className="sticky top-0 z-20 rounded-2xl border border-terracotta/40 bg-op-surface p-3 space-y-2 shadow-sm"
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="text-sm font-medium min-w-0">
              {t("bulkSelectedCount", { count: selected.size })}
              {outside > 0 && (
                <span className="ml-2 font-normal text-[11px] text-op-muted">
                  {t("insSelectedOutside", { count: outside })}
                </span>
              )}
            </span>
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => {
                  setBulkMode("category");
                  setBulkNote(null);
                }}
                className={
                  "h-8 px-3 rounded-full text-xs font-medium border " +
                  (bulkMode === "category"
                    ? "bg-ink text-bone border-ink"
                    : "border-op-border hover:bg-op-bg")
                }
              >
                {t("bulkChangeCategory")}
              </button>
              <button
                type="button"
                onClick={() => {
                  setBulkMode("measureKind");
                  setBulkNote(null);
                }}
                className={
                  "h-8 px-3 rounded-full text-xs font-medium border " +
                  (bulkMode === "measureKind"
                    ? "bg-ink text-bone border-ink"
                    : "border-op-border hover:bg-op-bg")
                }
              >
                {t("bulkChangeMeasure")}
              </button>
              <button
                type="button"
                onClick={() => {
                  setBulkMode("tax");
                  setBulkTax(BULK_TAX_UNCHOSEN);
                  setBulkNote(null);
                }}
                className={
                  "h-8 px-3 rounded-full text-xs font-medium border " +
                  (bulkMode === "tax"
                    ? "bg-ink text-bone border-ink"
                    : "border-op-border hover:bg-op-bg")
                }
              >
                {t("bulkChangeTax")}
              </button>
              {/* Archivar / recuperar: las mismas reglas del botón de la fila. */}
              <button
                type="button"
                onClick={() => void applyBulkActive(false)}
                disabled={bulkBusy}
                className="h-8 px-3 rounded-full text-xs font-medium border border-op-border hover:bg-op-bg disabled:opacity-40"
              >
                {t("bulkArchive")}
              </button>
              <button
                type="button"
                onClick={() => void applyBulkActive(true)}
                disabled={bulkBusy}
                className="h-8 px-3 rounded-full text-xs font-medium border border-op-border hover:bg-op-bg disabled:opacity-40"
              >
                {t("bulkRestore")}
              </button>
              <button
                type="button"
                onClick={exportSelection}
                className="h-8 px-3 rounded-full text-xs font-medium border border-op-border hover:bg-op-bg"
              >
                {t("bulkExport")}
              </button>
              {/* Elimina los que se pueden; el diálogo dice cuáles no y por qué. */}
              <button
                type="button"
                onClick={() => {
                  setBulkMode(null);
                  setBulkNote(null);
                  setBulkDeleting(true);
                }}
                disabled={bulkBusy}
                className="h-8 px-3 rounded-full text-xs font-medium border border-danger/30 text-danger hover:bg-danger/10 disabled:opacity-40"
              >
                {t("bulkDelete")}
              </button>
              <button
                type="button"
                onClick={clearSelection}
                className="h-8 px-2 text-xs text-op-muted underline underline-offset-2 hover:text-ink"
              >
                {t("bulkClear")}
              </button>
            </div>
          </div>
          {bulkMode === "category" && (
            <div className="space-y-2">
              {/* Sub-opción: mover los seleccionados vs renombrar la categoría */}
              <div className="flex items-center gap-2">
                {(
                  [
                    ["move", t("bulkCatMove")],
                    ["rename", t("bulkCatRename")],
                  ] as ["move" | "rename", string][]
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => {
                      if (value === "rename" && !renameFrom) {
                        // Default: categoría común de los seleccionados o la 1ra.
                        const cats = new Set(
                          items
                            .filter((i) => selected.has(i.id) && i.category)
                            .map((i) => i.category as string),
                        );
                        setRenameFrom(
                          cats.size === 1 ? [...cats][0] : (categories[0] ?? ""),
                        );
                      }
                      setCatAction(value);
                    }}
                    className={
                      "h-7 px-3 rounded-full text-[11px] font-medium border " +
                      (catAction === value
                        ? "bg-op-text text-op-surface border-op-text"
                        : "border-op-border hover:bg-op-bg")
                    }
                  >
                    {label}
                  </button>
                ))}
              </div>
              {catAction === "move" ? (
                <div className="flex items-center gap-2">
                  <input
                    value={bulkCategory}
                    onChange={(e) => setBulkCategory(e.target.value)}
                    list="insumos-bulk-cats"
                    maxLength={60}
                    placeholder={t("bulkCategoryPlaceholder")}
                    className="flex-1 min-h-[40px] px-3 rounded-lg border border-op-border bg-op-bg text-sm focus:outline-none focus:border-op-text/40"
                  />
                  <datalist id="insumos-bulk-cats">
                    {categories.map((c) => (
                      <option key={c} value={c} />
                    ))}
                  </datalist>
                  <button
                    type="button"
                    onClick={applyBulk}
                    disabled={bulkBusy}
                    className="mp-btn mp-btn--accent mp-btn--sm shrink-0"
                  >
                    {bulkBusy ? t("saving") : t("bulkApply")}
                  </button>
                </div>
              ) : (
                <div className="space-y-1.5">
                  <div className="flex items-center gap-2 flex-wrap">
                    <select
                      value={renameFrom}
                      onChange={(e) => setRenameFrom(e.target.value)}
                      className="min-h-[40px] px-2 rounded-lg border border-op-border bg-op-bg text-sm"
                    >
                      {categories.length === 0 && <option value="">—</option>}
                      {categories.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                    <span aria-hidden className="text-op-muted">
                      {"→"}
                    </span>
                    <input
                      value={renameTo}
                      onChange={(e) => setRenameTo(e.target.value)}
                      maxLength={60}
                      placeholder={t("bulkRenameToPlaceholder")}
                      className="flex-1 min-w-[8rem] min-h-[40px] px-3 rounded-lg border border-op-border bg-op-bg text-sm focus:outline-none focus:border-op-text/40"
                    />
                    <button
                      type="button"
                      onClick={applyBulk}
                      disabled={bulkBusy || !renameFrom || !renameTo.trim()}
                      className="mp-btn mp-btn--accent mp-btn--sm shrink-0"
                    >
                      {bulkBusy ? t("saving") : t("bulkApply")}
                    </button>
                  </div>
                  <p className="text-[11px] text-op-muted">
                    {t("bulkRenameHint")}
                  </p>
                </div>
              )}
            </div>
          )}
          {bulkMode === "tax" && (
            <div className="flex flex-col sm:flex-row sm:items-center gap-2">
              <BulkTaxPicker country={country} value={bulkTax} onChange={setBulkTax} disabled={bulkBusy} />
              <button
                type="button"
                onClick={() => void applyBulkTax()}
                disabled={bulkBusy || bulkTax === BULK_TAX_UNCHOSEN}
                className="mp-btn mp-btn--accent mp-btn--sm w-full sm:w-auto sm:shrink-0"
              >
                {bulkBusy
                  ? t("saving")
                  : outside > 0
                    ? t("bulkTaxApplyConfirmOutside", { count: selected.size, outside })
                    : t("bulkTaxApplyConfirm", { count: selected.size })}
              </button>
            </div>
          )}
          {bulkMode === "measureKind" && (
            <div className="flex items-center gap-2">
              <select
                value={bulkMeasure}
                onChange={(e) => setBulkMeasure(e.target.value as MeasureKind)}
                className="flex-1 min-h-[40px] px-3 rounded-lg border border-op-border bg-op-bg text-sm"
              >
                {MEASURE_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {t(DIM_LABEL_KEYS[k])}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={applyBulk}
                disabled={bulkBusy}
                className="mp-btn mp-btn--accent mp-btn--sm shrink-0"
              >
                {bulkBusy ? t("saving") : t("bulkApply")}
              </button>
            </div>
          )}
        </div>
      )}
      {bulkNote && <div className="text-xs text-op-muted">{bulkNote}</div>}

      {/* Lista */}
      {items.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-op-border bg-op-surface/50 p-8 text-center">
          <div className="font-display text-lg mb-1">{t("emptyTitle")}</div>
          <p className="text-sm text-op-muted">{t("emptyBody")}</p>
        </div>
      ) : filtered.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-op-border bg-op-surface/50 p-8 text-center text-sm text-op-muted">
          {t("emptyFiltered")}
        </div>
      ) : (
        <>
          {/* Cuántos se están viendo + cómo funciona el rango con Shift. */}
          {/* Recuento + ayudas. La del tramo con Shift solo donde hay puntero
              fino y teclado (`mp-fine-pointer`): en una pantalla táctil no
              aplica y encima llegaba al borde. */}
          <div className="flex items-baseline justify-between gap-3 text-[11px] text-op-muted">
            <span className="shrink-0">{t("insCount", { count: filtered.length })}</span>
            <span className="truncate">{t(onlyDeletable ? "noMovementsHint" : "ingredientArchiveHint")}</span>
            <span className="mp-fine-pointer shrink-0">{t("insSelectHint")}</span>
          </div>
          {/* Desde 1024 px, la tabla densa; abajo, tarjetas (en dos columnas si la lista es ancha). */}
          {table ? (
            <InsumosTable
              rows={filtered}
              taxOf={taxOf}
              currency={currency}
              selected={selected}
              sort={sort}
              expanded={expanded}
              busy={bulkBusy}
              togglingId={togglingId}
              deletable={deletable}
              allSelected={allFilteredSelected}
              onToggleSort={(column: IngredientSortColumn) => setSort((cur) => nextIngredientSort(cur, column))}
              onToggleRow={toggleSelect}
              onToggleAll={toggleSelectAllFiltered}
              onExpand={setExpanded}
              onEdit={(i) => setSheet({ mode: "edit", item: i })}
              onMovements={canSeeMovements ? openMovements : undefined}
              onMerge={setMerging}
              onArchive={(i) => void toggleActive(i)}
              onDelete={(i) => setDeleting(i)}
            />
          ) : (
            <InsumosCards
              allSelected={allFilteredSelected}
              onToggleAll={toggleSelectAllFiltered}
              rows={filtered}
              taxOf={taxOf}
              currency={currency}
              selected={selected}
              expanded={expanded}
              busy={bulkBusy}
              togglingId={togglingId}
              deletable={deletable}
              onToggleRow={toggleSelect}
              onExpand={setExpanded}
              onEdit={(i) => setSheet({ mode: "edit", item: i })}
              onMovements={canSeeMovements ? openMovements : undefined}
              onMerge={setMerging}
              onArchive={(i) => void toggleActive(i)}
              onDelete={(i) => setDeleting(i)}
            />
          )}
        </>
      )}

      {sheet && (
        <IngredientSheet
          editing={sheet.mode === "edit" ? sheet.item : null}
          currency={currency}
          country={country}
          categories={categories}
          onClose={closeSheet}
          onSaved={(saved) => {
            // Un insumo recién creado no tiene nada que lo referencie.
            if (!items.some((x) => x.id === saved.id)) setDeletable((prev) => new Set(prev).add(saved.id));
            upsert(saved);
            closeSheet();
          }}
          onBarcodeMoved={(source) =>
            setItems((prev) => prev.map((item) => item.id === source.id
              ? { ...item, barcode: source.barcode, barcodes: [...(source.barcodes ?? [])] }
              : item))
          }
          onDelete={(item) => setDeleting(item)}
          onOpenExisting={(id) => {
            const existing = items.find((x) => x.id === id);
            if (existing) setSheet({ mode: "edit", item: existing });
            else closeSheet();
          }}
          onMovements={canSeeMovements ? openMovements : undefined}
          onArchive={(item) => {
            closeSheet();
            void toggleActive(item);
          }}
        />
      )}

      {movementsOf && (
        <IngredientMovementsPanel ingredient={movementsOf} currency={currency} onMerge={() => setMerging(movementsOf)} onClose={closeMovements} />
      )}

      {merging && (
        <IngredientMergeDialog source={merging} items={items} currency={currency}
          onClose={(done) => {
            setMerging(null);
            if (done) {
              setMovementsOf(null);
              setSheet(null);
              removeItems([merging.id]);
              setBeforeMerge(initial);
              router.refresh();
            }
          }}
        />
      )}

      {deleting && (
        <IngredientDeleteDialog
          ingredient={deleting}
          onClose={() => setDeleting(null)}
          onDeleted={handleDeleted}
          onArchive={() => {
            const item = deleting;
            setDeleting(null);
            if (sheet?.mode === "edit" && sheet.item.id === item.id) closeSheet();
            void toggleActive(item);
          }}
        />
      )}

      {bulkDeleting && (
        <BulkDeleteIngredientsDialog
          ids={[...selected]}
          onClose={() => setBulkDeleting(false)}
          onDone={handleBulkDeleted}
        />
      )}

      {importing && (
        <ImportInsumosSheet
          currency={currency}
          onClose={() => setImporting(false)}
          onImported={() => {
            setImporting(false);
            // La siembra crea insumos + movimientos server-side; recargamos
            // la lista desde el server para reflejarlos (más simple y seguro
            // que reconstruir las filas en el cliente).
            router.refresh();
          }}
        />
      )}
    </div>
  );
}

function IngredientSheet({
  editing,
  currency,
  country,
  categories,
  onClose,
  onSaved,
  onBarcodeMoved,
  onDelete,
  onArchive,
  onMovements,
  onOpenExisting,
}: {
  editing: Ingredient | null;
  currency: string;
  /** País del comercio: decide las tarifas de IVA que se ofrecen. */
  country: string;
  categories: string[];
  onClose: () => void;
  onSaved: (i: Ingredient) => void;
  /** Un código pasó de otro insumo a este: llega el registro del que lo soltó. */
  onBarcodeMoved?: (source: IngredientBarcodeUpdate) => void;
  /** «Eliminar» de la ficha: abre la confirmación (solo al editar). */
  onDelete: (i: Ingredient) => void;
  /** «Ver movimientos» de la ficha (solo al editar y con Inventario). */
  onMovements?: (i: Ingredient, opener: HTMLElement) => void;
  /** «Archivar», cuando el insumo no se puede eliminar. */
  onArchive: (i: Ingredient) => void;
  /** «Usar este» frente a un insumo parecido: abre su ficha en vez de crear otro. */
  onOpenExisting?: (id: string) => void;
}) {
  const t = useTranslations("opErp");
  const locale = useLocale() as Locale;
  const [referencePriceRaw, setReferencePriceRaw] = useState(
    editing?.referencePriceCents != null ? String(editing.referencePriceCents / 100) : "",
  );
  // Impuesto de compra por defecto (null = sin definir: manda el historial).
  const [purchaseTax, setPurchaseTax] = useState<LineTaxChoice | null>(() =>
    editing ? ingredientTax(editing) : null,
  );
  const [name, setName] = useState(editing?.name ?? "");
  const [category, setCategory] = useState(editing?.category ?? "");
  const [measureKind, setMeasureKind] = useState<MeasureKind>(
    editing?.measureKind ?? "mass",
  );
  const [sku, setSku] = useState(editing?.sku ?? "");
  const [barcode, setBarcode] = useState(editing?.barcode ?? "");
  const [notes, setNotes] = useState(editing?.notes ?? "");
  // A4 — punto de reorden / cantidad a pedir en unidades display; vacío =
  // null (sin aviso). Se convierten con toBaseQty al guardar.
  const [point, setPoint] = useState<QtyEntry>(() =>
    baseToQtyEntry(
      editing?.reorderPointBase ?? null,
      editing?.measureKind ?? "mass",
    ),
  );
  const [orderQty, setOrderQty] = useState<QtyEntry>(() =>
    baseToQtyEntry(
      editing?.reorderQtyBase ?? null,
      editing?.measureKind ?? "mass",
    ),
  );
  // POST no acepta los campos de reorden: al crear se hace POST + PATCH.
  // Si el PATCH falla, `created` deja el sheet en modo edición para que el
  // reintento no choque con name_taken.
  const [trackInventory, setTrackInventory] = useState(editing?.trackInventory ?? true);
  const [created, setCreated] = useState<Ingredient | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  /** «Ese código ya está en otro insumo», con su nombre y si está archivado. */
  function barcodeTakenText(owner: unknown): string {
    const o = owner as { name?: unknown; active?: unknown } | null | undefined;
    if (!o || typeof o.name !== "string" || o.name === "") return t("errBarcodeTaken");
    return t(o.active === false ? "errBarcodeTakenByArchived" : "errBarcodeTakenBy", { name: o.name });
  }

  const [stockReset, setStockReset] = useState<StockResetSnapshot | null>(null);
  /** «Ya existe un insumo parecido» (409 similar_exists) al crear. */
  const [similar, setSimilar] = useState<IngredientCandidate[] | null>(null);
  /** El código digitado ya es de otro insumo: se ofrece pasárselo a este. */
  const [taken, setTaken] = useState<{ code: string; owner: BarcodeOwnerRef } | null>(null);

  const current = editing ?? created;

  // Con referencias (lista de precios hoy; movimientos/recetas mañana) la
  // dimensión queda bloqueada — cambiarla corrompería cantidades históricas.
  const measureLocked = (editing?._count.supplierItems ?? 0) > 0;

  // Al cambiar la dimensión, las unidades digitadas dejan de existir
  // (kg no es unidad de volumen): se resetean a la base de la nueva.
  function changeMeasureKind(k: MeasureKind) {
    if (k === measureKind) return;
    setMeasureKind(k);
    setReferencePriceRaw("");
    setPurchaseTax(null);
    setPoint((p) => ({ ...p, unit: DEFAULT_INPUT_UNIT[k] }));
    setOrderQty((p) => ({ ...p, unit: DEFAULT_INPUT_UNIT[k] }));
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    // A second explicit action is required to clear stock. Pressing Enter
    // or submitting the edit form must never implicitly confirm it.
    if (!stockReset) void save();
  }

  /** «Pasárselo a este insumo»: guarda y, en el mismo paso, le pasa el código. */
  function takeBarcode() {
    if (!taken || busy) return;
    if (!window.confirm(t("barcodeTakeConfirm", { code: taken.code, owner: taken.owner.name, name: name.trim() }))) return;
    void save(undefined, taken);
  }

  async function save(resetStock?: StockResetSnapshot, take?: { code: string; owner: BarcodeOwnerRef }, similarConfirmed?: string[]) {
    if (busy) return;
    setErr(null);
    setSimilar(null);

    const referencePriceCents = parseReferencePriceInput(referencePriceRaw);
    if (referencePriceCents === "invalid") {
      setErr(t("errCostInvalid"));
      return;
    }

    const reorderPointBase = trackInventory ? parseOptionalQty(point, measureKind) : null;
    const reorderQtyBase = trackInventory ? parseOptionalQty(orderQty, measureKind) : null;
    if (reorderPointBase === "invalid" || reorderQtyBase === "invalid") {
      setErr(t("reorderErrInvalid"));
      return;
    }

    setBusy(true);
    const payload: Record<string, unknown> = {
      name: name.trim(),
      trackInventory,
      category: category.trim() || null,
      sku: sku.trim() || null,
      // Se manda crudo: la API es la que normaliza (un solo punto de
      // limpieza para el formulario y para cualquier import futuro). Si el
      // código viene de otro insumo, primero se guarda sin él y se le pasa
      // después (abajo): mientras tanto sigue siendo del otro.
      ...(take ? (current ? {} : { barcode: null }) : { barcode: barcode || null }),
      notes: notes.trim() || null,
      ...(!current || referencePriceCents !== (current.referencePriceCents ?? null) || measureKind !== current.measureKind
        ? { referencePriceCents }
        : {}),
      // Las dos van juntas; el API las escribe juntas (y el CHECK lo exige).
      purchaseTaxIvaPct: purchaseTax ? purchaseTax.ivaPct : null,
      purchaseTaxInc: purchaseTax?.inc ?? false,
    };
    // Con la dimensión bloqueada ni siquiera se manda el campo.
    if (!measureLocked) payload.measureKind = measureKind;
    // «Crear de todos modos» frente a insumos parecidos (solo al crear).
    if (!current && similarConfirmed?.length) payload.similarConfirmed = similarConfirmed;
    // El PATCH acepta el reorden directo; el POST no (se encadena abajo).
    if (current) {
      payload.reorderPointBase = reorderPointBase;
      payload.reorderQtyBase = reorderQtyBase;
      if (resetStock && !trackInventory) payload.resetStock = resetStock;
    }

    try {
      const r = await fetch(
        current
          ? `/api/operator/ingredients/${current.id}`
          : "/api/operator/ingredients",
        {
          method: current ? "PATCH" : "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        },
      );
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        if (
          (j.error === "inventory_balance_remaining" || j.error === "stock_reset_conflict") &&
          j.stockReset
        ) {
          setStockReset(j.stockReset as StockResetSnapshot);
          setErr(j.error === "stock_reset_conflict" ? t("stockResetChanged") : null);
          return;
        }
        const candidates = j.error === "similar_exists" ? parseSimilarCandidates(j.candidates) : [];
        if (candidates.length) {
          setSimilar(candidates);
          return;
        }
        const owner = j.error === "barcode_taken" ? barcodeTakenOwner(j) : null;
        const code = normalizeBarcode(barcode);
        if (owner && code && owner.id !== current?.id) {
          // Dice quién lo tiene y ofrece pasárselo a este en un paso.
          setTaken({ code, owner });
          setErr(t(owner.active ? "ingredientCodeTakenBy" : "ingredientCodeTakenByArchived", { name: owner.name }));
          return;
        }
        setErr(
          j.error === "inventory_balance_remaining"
            ? t("errInventoryBalance")
            : j.error === "name_taken"
            ? t("errNameTaken")
            : j.error === "barcode_taken"
              ? barcodeTakenText(j.owner)
              : j.error === "measure_locked"
                ? t("errMeasureLocked")
                : t("errSaveFailed"),
        );
        return;
      }
      const j = await r.json();
      let saved = j.ingredient as Ingredient;
      if (!saved?.id) throw new Error("invalid_ingredient_response");

      // Crear con reorden: PATCH encadenado solo con esos campos.
      if (!current && (reorderPointBase != null || reorderQtyBase != null)) {
        setCreated({ ...saved, _count: { supplierItems: 0 } });
        const r2 = await fetch(`/api/operator/ingredients/${saved.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reorderPointBase, reorderQtyBase }),
        });
        if (!r2.ok) {
          setErr(t("errSaveFailed"));
          return;
        }
        const j2 = await r2.json();
        saved = j2.ingredient as Ingredient;
        if (!saved?.id) throw new Error("invalid_ingredient_response");
      }

      if (take) {
        // El insumo ya existe (creado o guardado): si algo falla desde aquí,
        // el formulario queda en modo edición y se puede reintentar.
        if (!current) setCreated({ ...saved, _count: { supplierItems: 0 } });
        const moved = await moveIngredientBarcode(take.owner.id, take.code, saved.id);
        if (!moved.ok) {
          setErr(t(moved.errorKey, moved.errorValues));
          return;
        }
        setTaken(null);
        onBarcodeMoved?.(moved.ingredient);
        // Ya es suyo: queda como su código principal, que es lo que se digitó.
        const r3 = await fetch(`/api/operator/ingredients/${saved.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ barcode: take.code }),
        });
        if (!r3.ok) {
          setErr(t("errSaveFailed"));
          return;
        }
        const j3 = await r3.json();
        saved = j3.ingredient as Ingredient;
        if (!saved?.id) throw new Error("invalid_ingredient_response");
      }

      // POST/PATCH no incluyen _count — nuevo insumo arranca sin proveedores.
      onSaved({
        ...saved,
        stockLevel: resetStock && !trackInventory ? { qtyBase: 0, totalValueCents: 0 } : current?.stockLevel,
        _count: { supplierItems: editing?._count.supplierItems ?? 0 },
      });
    } catch {
      // Keep all fields, and the ID of a successfully created ingredient,
      // so a connection failure can be retried without losing the edit.
      setErr(t("errSaveFailed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      // Sin cierre al tocar afuera: es un formulario, y un clic perdido borraba lo digitado.
      className="fixed inset-0 z-50 bg-ink/40 flex items-end md:items-center justify-center p-0 md:p-6"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={editing ? t("editIngredient") : t("newIngredient")}
        className="w-full md:max-w-lg bg-op-surface rounded-t-3xl md:rounded-3xl border border-op-border max-h-[90dvh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={scrollDialogStickyHeaderOp}>
          <div className="min-w-0">
            <h2 className="font-display text-2xl">
              {editing ? t("editIngredient") : t("newIngredient")}
            </h2>
            {editing && onMovements && (
              // Se abre encima de la ficha: al cerrarlo se sigue editando donde estaba.
              <button
                type="button"
                onClick={(e) => onMovements(editing, e.currentTarget)}
                className="mt-1 inline-flex min-h-[32px] items-center text-xs font-medium underline underline-offset-2 hover:text-ink"
              >
                {t("insMovEditorLink")}
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-op-muted text-sm shrink-0 min-h-[44px] min-w-[44px] -mt-2 -mr-2"
            aria-label={t("cancel")}
          >
            {"✕"}
          </button>
        </div>

        <div className={`${scrollDialogBodyScroll} ${scrollDialogScrollPadOp}`}>
        <form onSubmit={submit} className="space-y-3">
          <fieldset disabled={busy || !!stockReset} hidden={!!stockReset} className="space-y-3 min-w-0">
          <Field label={t("fieldName")} required>
            <input
              type="text"
              required
              value={name}
              onChange={(e) => { setName(e.target.value); setSimilar(null); }}
              placeholder={t("namePlaceholder")}
              maxLength={120}
              className={inputCls}
            />
          </Field>

          <Field label={t("fieldCategory")}>
            <input
              type="text"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              placeholder={t("categoryPlaceholder")}
              maxLength={60}
              list="insumo-categories"
              className={inputCls}
            />
            <datalist id="insumo-categories">
              {categories.map((c) => (
                <option key={c} value={c} />
              ))}
            </datalist>
          </Field>

          <Field
            label={t("fieldMeasure")}
            required
            hint={measureLocked ? undefined : t("measureHint")}
          >
            {measureLocked ? (
              <>
                <div className="min-h-[44px] px-3 rounded-lg border border-op-border bg-op-bg/60 text-sm text-op-muted flex items-center">
                  {`${t(DIM_LABEL_KEYS[measureKind])} — ${unitSymbols(measureKind)}`}
                </div>
                <div className="text-[10px] text-op-muted mt-1">
                  {t("measureLockedHint")}
                </div>
              </>
            ) : (
              <div className="grid grid-cols-3 gap-2">
                {MEASURE_KINDS.map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => changeMeasureKind(k)}
                    className={
                      "min-h-[44px] px-2 py-2 rounded-xl border text-center transition-colors " +
                      (measureKind === k
                        ? "border-ink bg-ink text-bone"
                        : "border-op-border bg-op-bg hover:bg-op-surface")
                    }
                  >
                    <div className="text-xs font-medium">
                      {t(DIM_LABEL_KEYS[k])}
                    </div>
                    <div
                      className={
                        "font-mono text-[10px] mt-0.5 " +
                        (measureKind === k ? "text-bone/70" : "text-op-muted")
                      }
                    >
                      {unitSymbols(k)}
                    </div>
                  </button>
                ))}
              </div>
            )}
          </Field>

          <InventoryTrackingField checked={trackInventory} onChange={setTrackInventory} kind="ingredient" disabled={busy} />

          {current && (
            <div className="rounded-xl border border-op-border bg-op-bg p-3">
              <IngredientCostSummary ingredient={current} currency={currency} purchaseOpensNewTab />
            </div>
          )}

          <Field label={t("insTaxFieldLabel")} hint={t("insTaxFieldHint")}>
            <IngredientTaxPicker
              id="ingredient-purchase-tax"
              country={country}
              value={purchaseTax}
              onChange={setPurchaseTax}
              disabled={busy}
              className={inputCls}
            />
          </Field>

          <Field
            label={t("ingredientReferenceLabel", { currency, unit: referencePriceUnit(measureKind) })}
            hint={t("ingredientReferenceHint")}
          >
            <MoneyInput
              value={referencePriceRaw}
              onChange={setReferencePriceRaw}
              fractionDigits={2}
              ariaLabel={t("ingredientReferenceLabel", { currency, unit: referencePriceUnit(measureKind) })}
              placeholder={t("ingredientReferenceUnset")}
              className={inputCls}
            />
          </Field>
          {editing?.stockLevel && editing.stockLevel.qtyBase > 0 && (
            <p className="text-xs text-op-muted">
              {t("ingredientAverageCost", {
                price: formatMoney(Math.round(editing.stockLevel.totalValueCents * REFERENCE_PRICE_QTY_BASE / editing.stockLevel.qtyBase), { currency, locale, fractionDigits: 2 }),
                unit: referencePriceUnit(editing.measureKind),
              })}
            </p>
          )}

          {trackInventory && <>
          <Field label={t("reorderPointLabel")} hint={t("reorderPointHint")}>
            <QtyUnitInput
              kind={measureKind}
              entry={point}
              onChange={setPoint}
            />
          </Field>

          <Field label={t("reorderQtyLabel")} hint={t("reorderQtyHint")}>
            <QtyUnitInput
              kind={measureKind}
              entry={orderQty}
              onChange={setOrderQty}
            />
          </Field>

          </>}

          <Field label={t("fieldSku")}>
            <input
              type="text"
              value={sku}
              onChange={(e) => setSku(e.target.value)}
              placeholder={t("skuPlaceholder")}
              maxLength={60}
              className={inputCls}
            />
          </Field>

          <Field label={t("fieldBarcode")} hint={t("barcodeHint")}>
            <input
              type="text"
              value={barcode}
              onChange={(e) => { setBarcode(e.target.value); setTaken(null); }}
              // El lector HID "teclea" el código y remata con Enter: sin
              // esto, ese Enter enviaría el formulario a medio llenar
              // apenas se escanea el empaque.
              onKeyDown={(e) => {
                if (e.key === "Enter") e.preventDefault();
              }}
              placeholder={t("barcodePlaceholder")}
              maxLength={BARCODE_MAX_LENGTH}
              autoComplete="off"
              className={inputCls + " font-mono"}
            />
          </Field>

          <Field label={t("fieldNotes")}>
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              maxLength={1000}
              rows={3}
              className="w-full px-3 py-2 rounded-lg border border-op-border bg-op-bg text-sm focus:outline-none focus:border-op-text/40"
            />
          </Field>

          </fieldset>

          {/* Eliminar o archivar: el server dice si se puede eliminar. */}
          {editing && !stockReset && (
            <IngredientDeletePanel
              ingredient={editing}
              disabled={busy}
              onDelete={() => onDelete(editing)}
              onArchive={() => onArchive(editing)}
            />
          )}

          {similar && (
            <SimilarIngredientsNotice candidates={similar} busy={busy}
              onUse={onOpenExisting ? (c) => onOpenExisting(c.id) : undefined}
              onCreateAnyway={() => void save(undefined, undefined, similar.map((c) => c.id))} />
          )}
          {err && <div role="alert" className="text-xs text-danger">{err}</div>}
          {taken && !stockReset && (
            <button type="button" onClick={takeBarcode} disabled={busy} className="mp-btn mp-btn--secondary mp-btn--sm">
              {t("barcodeTakeHere")}
            </button>
          )}

          {stockReset ? (
            <StockResetConfirmation
              snapshot={stockReset}
              name={name.trim()}
              currency={currency}
              busy={busy}
              onCancel={() => { setStockReset(null); setErr(null); }}
              onConfirm={() => { void save(stockReset); }}
            />
          ) : (

          <div className="flex items-center justify-end gap-3 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="mp-btn mp-btn--secondary"
            >
              {t("cancel")}
            </button>
            <button
              type="submit"
              disabled={busy || name.trim().length === 0}
              className="mp-btn mp-btn--primary"
            >
              {busy ? t("saving") : t("save")}
            </button>
          </div>
          )}
        </form>
        </div>
      </div>
    </div>
  );
}

/** Cantidad + unidad display (mismo patrón que los sheets de inventario). */
function QtyUnitInput({
  kind,
  entry,
  onChange,
}: {
  kind: MeasureKind;
  entry: QtyEntry;
  onChange: (e: QtyEntry) => void;
}) {
  const unitOptions = DISPLAY_UNITS[kind];
  return (
    <div className="flex gap-2">
      <input
        type="text"
        inputMode="decimal"
        value={entry.raw}
        onChange={(e) => onChange({ ...entry, raw: sanitizeDecimalInput(e.target.value) })}
        className={inputCls + " flex-1"}
      />
      <select
        value={entry.unit}
        onChange={(e) => onChange({ ...entry, unit: e.target.value })}
        disabled={unitOptions.length < 2}
        className="min-h-[44px] w-24 px-3 rounded-lg border border-op-border bg-op-bg text-sm disabled:opacity-40"
      >
        {unitOptions.map((u) => (
          <option key={u.symbol} value={u.symbol}>
            {u.symbol}
          </option>
        ))}
      </select>
    </div>
  );
}

function Field({
  label,
  required,
  hint,
  children,
}: {
  label: string;
  required?: boolean;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="block">
      <div className="font-mono text-[10px] tracking-[0.15em] uppercase text-op-muted mb-1">
        {label}
        {required && <span className="text-danger ml-1">{"*"}</span>}
      </div>
      {children}
      {hint && <div className="text-[10px] text-op-muted mt-1">{hint}</div>}
    </label>
  );
}

const inputCls =
  "w-full min-h-[44px] px-3 rounded-lg border border-op-border bg-op-bg text-sm focus:outline-none focus:border-op-text/40";
