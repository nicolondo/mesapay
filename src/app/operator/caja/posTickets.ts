// Los tiquetes de la caja como ESTADO: qué es un tiquete, qué pasa con
// él cuando una ronda viaja y cómo se reconcilia con lo que manda el
// servidor. Puro, sin React: es donde estuvo el cobro doble y hay que
// poder probarlo sin montar la pantalla.
import { cartSubtotalCents, type PosCartLine } from "./posCart";

export type TicketLine = {
  id: string;
  name: string;
  qty: number;
  unitCents: number;
  notes: string | null;
  modifiers: unknown;
  menuItemModifiers: unknown;
};

/** Un tiquete tal como lo manda la página (lo que hay en la base). */
export type SavedTicket = {
  id: string;
  tableId: string;
  shortCode: string;
  customerName: string | null;
  subtotalCents: number;
  taxCents: number;
  discountCents: number;
  lines: TicketLine[];
};

/** Un tiquete en la pantalla: el que se arma y los que ya están guardados. */
export type Ticket = {
  /** Clave local y estable, también para los guardados. */
  key: string;
  /** Null mientras el tiquete sólo exista en esta pantalla. */
  orderId: string | null;
  /** La fila oculta `kind = pos` sobre la que vive la orden. */
  tableId: string | null;
  shortCode: string | null;
  customerName: string;
  /**
   * El nombre tal como quedó en la BASE. Se compara con el de arriba
   * para saber si hay que mandar el PATCH — incluido el caso de borrarlo,
   * que antes no se mandaba y dejaba el nombre viejo en la cuenta.
   */
  savedName: string | null;
  /** Lo que todavía no se mandó al servidor. */
  cart: PosCartLine[];
  /**
   * Token de IDEMPOTENCIA del envío en curso. Nace con el primer intento
   * y sobrevive a un fallo de red, así que el reintento manda el mismo:
   * el servidor devuelve la ronda que ya creó en vez de duplicarla. Se
   * borra en cuanto el envío se confirma.
   */
  roundToken: string | null;
  /** Lo ya guardado (sólo lectura acá: se corrige desde el cobro). */
  saved: TicketLine[];
  savedSubtotalCents: number;
};

let seq = 0;

export function newTicket(): Ticket {
  return {
    key: `local-${++seq}`,
    orderId: null,
    tableId: null,
    shortCode: null,
    customerName: "",
    savedName: null,
    cart: [],
    roundToken: null,
    saved: [],
    savedSubtotalCents: 0,
  };
}

/** La clave que tendrá el próximo tiquete local (para activarlo). */
export function lastTicketKey(): string {
  return `local-${seq}`;
}

export function ticketFromSaved(t: SavedTicket): Ticket {
  return {
    key: t.id,
    orderId: t.id,
    tableId: t.tableId,
    shortCode: t.shortCode,
    customerName: t.customerName ?? "",
    savedName: t.customerName ?? null,
    cart: [],
    roundToken: null,
    saved: t.lines,
    savedSubtotalCents: Math.max(0, t.subtotalCents + t.taxCents - t.discountCents),
  };
}

/** Un identificador único para el token de idempotencia del envío. */
export function newRoundToken(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  // Firefox 107 sobre http:// no expone `crypto.randomUUID` (sólo en
  // contexto seguro). El token no es un secreto: sólo tiene que ser
  // distinto entre envíos.
  return `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Quita del carrito lo que ACABA DE VIAJAR, sin tocar lo que el cajero
 * marcó mientras la petición estaba en el aire.
 *
 * Vaciar el carrito entero perdería esos toques; dejarlo como estaba
 * —lo que hacía antes— vuelve a mandar la misma comida al retomar el
 * tiquete, y el cliente paga dos veces.
 */
export function subtractSent(
  cart: readonly PosCartLine[],
  sent: readonly PosCartLine[],
): PosCartLine[] {
  // Las claves de línea son únicas en los dos lados (`addToCart` suma
  // sobre la línea igual), así que basta restar por clave.
  const sentQty = new Map(sent.map((l) => [l.key, l.qty]));
  const out: PosCartLine[] = [];
  for (const line of cart) {
    const left = line.qty - (sentQty.get(line.key) ?? 0);
    if (left > 0) out.push({ ...line, qty: left });
  }
  return out;
}

/**
 * Las líneas enviadas, vistas como ya guardadas. Es lo que se muestra
 * entre que el servidor confirma y el refresco trae las de verdad; sus
 * importes salen del mismo cálculo que el servidor repite al recibirlas.
 */
export function cartLinesAsSaved(cart: readonly PosCartLine[]): TicketLine[] {
  return cart.map((l) => ({
    id: `sent-${l.key}`,
    name: l.name,
    qty: l.qty,
    unitCents: l.unitCents,
    notes: l.notes,
    modifiers: l.selections,
    menuItemModifiers: null,
  }));
}

/** El tiquete después de que su ronda viajó y el servidor la confirmó. */
export function ticketAfterSend(
  ticket: Ticket,
  sent: readonly PosCartLine[],
  opened: { orderId: string; tableId: string; shortCode?: string | null },
  name: string | null,
): Ticket {
  return {
    ...ticket,
    orderId: opened.orderId,
    tableId: opened.tableId,
    shortCode: opened.shortCode ?? ticket.shortCode,
    savedName: name,
    cart: subtractSent(ticket.cart, sent),
    roundToken: null,
    saved: [...ticket.saved, ...cartLinesAsSaved(sent)],
    savedSubtotalCents: ticket.savedSubtotalCents + cartSubtotalCents(sent),
  };
}

/**
 * Reconcilia lo que hay en pantalla con lo que manda el servidor en cada
 * refresco.
 *
 * El servidor manda la verdad de lo GUARDADO: líneas, importes y código
 * de cada tiquete abierto. Lo que sólo vive acá —el carrito sin enviar y
 * el nombre que el cajero está escribiendo— se conserva. Un tiquete que
 * el servidor ya no lista (cobrado o descartado desde otra caja) sale de
 * la tira salvo que tenga carrito propio sin enviar.
 */
export function mergeServerTickets(
  current: readonly Ticket[],
  server: readonly SavedTicket[],
): Ticket[] {
  const byKey = new Map(current.map((t) => [t.key, t]));
  const out: Ticket[] = server.map((s) => {
    const mine = byKey.get(s.id);
    const fresh = ticketFromSaved(s);
    if (!mine) return fresh;
    return {
      ...fresh,
      // Lo local manda sobre lo que todavía no viajó.
      customerName: mine.customerName,
      cart: mine.cart,
      roundToken: mine.roundToken,
    };
  });
  // Los puramente locales van después, en su orden.
  const seen = new Set(server.map((s) => s.id));
  for (const t of current) {
    if (seen.has(t.key)) continue;
    // Un guardado que el servidor ya no lista: se fue (cobrado o
    // descartado). Sólo se conserva si tiene algo sin enviar.
    if (t.orderId && t.cart.length === 0) continue;
    out.push(t);
  }
  return out.length > 0 ? out : [newTicket()];
}
