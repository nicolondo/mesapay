// La aritmética del tiquete de caja — pura, sin React ni DB.
//
// Vive aparte para poder probar lo que de verdad puede salir mal (el
// precio con modificadores, el agrupado de líneas repetidas, qué falta
// elegir antes de poder agregar) sin montar la pantalla entera.
import { computeSelectionsPriceDelta, type ModifierDef } from "@/lib/modifiers";
import { ROUND_ITEM_MAX_QTY } from "@/lib/orders/roundLimits";

export type PosSelections = Record<string, string | string[]>;

export type PosMenuItem = {
  id: string;
  categoryId: string;
  name: string;
  priceCents: number;
  available: boolean;
  modifiers: ModifierDef[];
};

/** Una línea del tiquete todavía no enviada. */
export type PosCartLine = {
  /** Identidad de la línea: mismo plato + mismas opciones + misma nota. */
  key: string;
  itemId: string;
  name: string;
  qty: number;
  /** Precio unitario YA con los modificadores sumados. */
  unitCents: number;
  selections: PosSelections;
  notes: string | null;
};

/**
 * Precio unitario de un plato con sus opciones. El servidor lo recalcula
 * igual al recibir la ronda (`computeSelectionsPriceDelta`), así que esto
 * es sólo lo que ve el cajero mientras arma.
 */
export function unitPriceCents(item: PosMenuItem, selections: PosSelections): number {
  return Math.max(0, item.priceCents + computeSelectionsPriceDelta(item.modifiers, selections));
}

/**
 * Identidad de una línea. Dos capuchinos grandes con la misma nota son
 * UNA línea de 2; si cambia una opción o la nota, son dos líneas.
 *
 * La representación es ESTRUCTURADA (JSON), no texto pegado con
 * separadores: con `A|B` se podía dar el caso de que dos opciones
 * llamadas «A» y «B» y una sola llamada «A|B» —con otro precio— dieran
 * la misma clave y acabaran sumadas en una línea. Las claves de los
 * grupos se ordenan para que el orden en que el cajero las tocó no
 * parta la línea; dentro de un grupo de casillas, las opciones también.
 */
export function cartLineKey(
  itemId: string,
  selections: PosSelections,
  notes: string | null,
): string {
  const stable = Object.keys(selections)
    .sort()
    .map((k) => {
      const v = selections[k];
      return [k, Array.isArray(v) ? [...v].sort() : v] as const;
    });
  return JSON.stringify([itemId, stable, notes ?? ""]);
}

/**
 * Agrega un plato al carrito, sumando a la línea igual si ya está.
 *
 * La cantidad se topa en `ROUND_ITEM_MAX_QTY`, el mismo máximo que valida
 * el servidor: pasarse hacía que el endpoint rebotara el tiquete ENTERO
 * sin decir qué línea sobraba, y el cajero no tenía cómo adivinarlo.
 */
export function addToCart(
  cart: readonly PosCartLine[],
  item: PosMenuItem,
  args: { selections?: PosSelections; notes?: string | null; qty?: number } = {},
): PosCartLine[] {
  const selections = args.selections ?? {};
  const notes = args.notes?.trim() ? args.notes.trim() : null;
  const qty = clampQty(args.qty ?? 1);
  const key = cartLineKey(item.id, selections, notes);
  const existing = cart.find((l) => l.key === key);
  if (existing) {
    return cart.map((l) => (l.key === key ? { ...l, qty: clampQty(l.qty + qty) } : l));
  }
  return [
    ...cart,
    {
      key,
      itemId: item.id,
      name: item.name,
      qty,
      unitCents: unitPriceCents(item, selections),
      selections,
      notes,
    },
  ];
}

/** Cantidad válida de una línea: entre 1 y el máximo del servidor. */
export function clampQty(qty: number): number {
  return Math.min(ROUND_ITEM_MAX_QTY, Math.max(1, Math.floor(qty)));
}

/** ¿Esta línea ya llegó al tope? La pantalla apaga su «+». */
export function lineAtMaxQty(qty: number): boolean {
  return qty >= ROUND_ITEM_MAX_QTY;
}

/** Cambia la cantidad de una línea. Llegar a 0 la borra. */
export function setLineQty(
  cart: readonly PosCartLine[],
  key: string,
  qty: number,
): PosCartLine[] {
  if (qty <= 0) return cart.filter((l) => l.key !== key);
  return cart.map((l) => (l.key === key ? { ...l, qty: clampQty(qty) } : l));
}

/** Σ de las líneas del carrito (sin enviar). */
export function cartSubtotalCents(cart: readonly PosCartLine[]): number {
  return cart.reduce((sum, l) => sum + l.unitCents * l.qty, 0);
}

export function cartItemCount(cart: readonly PosCartLine[]): number {
  return cart.reduce((sum, l) => sum + l.qty, 0);
}

/**
 * Los grupos OBLIGATORIOS que el plato todavía no tiene resueltos. Vacío
 * ⇒ se puede agregar de un toque, sin abrir la hoja.
 */
export function missingRequiredGroups(
  item: PosMenuItem,
  selections: PosSelections = {},
): ModifierDef[] {
  return item.modifiers.filter((m) => {
    if (!m.required) return false;
    const chosen = selections[m.id];
    if (chosen == null) return true;
    return Array.isArray(chosen) ? chosen.length === 0 : chosen.length === 0;
  });
}

/**
 * Las opciones con las que se abre la hoja: la `default` de cada grupo
 * que la tenga. Ahorra un toque en el caso común («Mediano»).
 */
export function defaultSelections(item: PosMenuItem): PosSelections {
  const out: PosSelections = {};
  for (const m of item.modifiers) {
    if (!m.default) continue;
    if (!m.opts.some((o) => o.label === m.default)) continue;
    out[m.id] = m.type === "checkbox" ? [m.default] : m.default;
  }
  return out;
}

/**
 * ¿Se puede agregar de un toque, sin abrir la hoja?
 *
 * Sólo si el plato NO tiene opciones. Con opciones siempre se abre la
 * hoja, aunque el grupo obligatorio traiga un valor por defecto: si no,
 * el cajero nunca podría pedir el grande, porque no hay forma de abrir
 * la hoja de una línea ya agregada. El `default` sigue sirviendo —entra
 * preseleccionado y la hoja se cierra con una tecla—, pero la decisión
 * la toma una persona.
 */
export function canQuickAdd(item: PosMenuItem): boolean {
  return item.available && item.modifiers.length === 0;
}

/** El cuerpo que espera `POST /api/tenant/[slug]/orders`. */
export function cartToOrderItems(cart: readonly PosCartLine[]) {
  return cart.map((l) => ({
    menuItemId: l.itemId,
    qty: l.qty,
    selections: l.selections,
    ...(l.notes ? { notes: l.notes } : {}),
  }));
}
