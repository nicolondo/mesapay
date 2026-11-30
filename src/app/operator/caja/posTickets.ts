// Los tiquetes de la caja como ESTADO: qué es un tiquete, qué pasa con
// él cuando una ronda viaja y cómo se reconcilia con lo que manda el
// servidor. Puro, sin React: es donde estuvo el cobro doble y hay que
// poder probarlo sin montar la pantalla.
import { cartSubtotalCents, clampQty, type PosCartLine } from "./posCart";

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

/**
 * UN ENVÍO EN VUELO: una copia INMUTABLE de las líneas que viajaron y el
 * token con el que viajaron.
 *
 * Es el corazón del reintento. Antes se reenviaba «lo que hubiera en el
 * carrito», así que si el cajero agregaba un plato entre el envío perdido
 * y el reintento, mandaba 2 unidades con el token de las 1 que ya estaban
 * guardadas: el servidor devolvía la ronda vieja y la pantalla daba por
 * guardado un plato que la base nunca recibió. La copia no cambia nunca;
 * lo que se marque después sale en otro envío, con otro token.
 */
export type PendingSend = {
  token: string;
  lines: PosCartLine[];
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
   * ¿El cajero TOCÓ el nombre en esta pantalla? Sólo entonces lo suyo
   * manda sobre el del servidor. Sin esta marca, una caja que recibía el
   * refresco con el nombre que la otra acababa de poner se quedaba con
   * el viejo y se lo devolvía a la base al guardar.
   */
  nameDirty: boolean;
  /** El nombre tal como quedó en la BASE. */
  savedName: string | null;
  /** Lo que todavía no se mandó al servidor. */
  cart: PosCartLine[];
  /** El envío que viajó y no se confirmó. Se reintenta TAL CUAL. */
  pending: PendingSend | null;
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
    nameDirty: false,
    savedName: null,
    cart: [],
    pending: null,
    saved: [],
    savedSubtotalCents: 0,
  };
}

export function ticketFromSaved(t: SavedTicket): Ticket {
  return {
    key: t.id,
    orderId: t.id,
    tableId: t.tableId,
    shortCode: t.shortCode,
    customerName: t.customerName ?? "",
    nameDirty: false,
    savedName: t.customerName ?? null,
    cart: [],
    pending: null,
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

/** Cuántas unidades tiene el tiquete a la vista: guardado + en vuelo + por mandar. */
export function ticketUnitCount(t: Ticket): number {
  const units = (lines: readonly { qty: number }[]) => lines.reduce((s, l) => s + l.qty, 0);
  return units(t.saved) + units(t.pending?.lines ?? []) + units(t.cart);
}

/** El total a la vista, con lo que está en vuelo incluido. */
export function ticketTotalCents(t: Ticket): number {
  return (
    t.savedSubtotalCents +
    cartSubtotalCents(t.pending?.lines ?? []) +
    cartSubtotalCents(t.cart)
  );
}

export function ticketIsEmpty(t: Ticket): boolean {
  return t.saved.length === 0 && t.cart.length === 0 && !t.pending;
}

/**
 * El próximo envío del tiquete: el que quedó en vuelo si lo hay —tal
 * cual, con su token— o uno nuevo con lo que haya en el carrito.
 */
export function nextSend(t: Ticket): PendingSend | null {
  if (t.pending) return t.pending;
  if (t.cart.length === 0) return null;
  return { token: newRoundToken(), lines: t.cart.map((l) => ({ ...l })) };
}

/**
 * Quita del carrito lo que ACABA DE SALIR, sin tocar lo que el cajero
 * marcó mientras la petición estaba en el aire.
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

/** El tiquete con el envío ya en vuelo: esas líneas salen del carrito. */
export function ticketWithPending(t: Ticket, send: PendingSend): Ticket {
  if (t.pending) return t;
  return { ...t, pending: send, cart: subtractSent(t.cart, send.lines) };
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

/**
 * El tiquete después de que el servidor CONFIRMÓ el envío en vuelo.
 * Sólo se dan por guardadas las líneas de esa copia.
 */
export function ticketAfterSend(
  ticket: Ticket,
  send: PendingSend,
  opened: { orderId: string; tableId: string; shortCode?: string | null },
  name: string | null,
): Ticket {
  return {
    ...ticket,
    orderId: opened.orderId,
    tableId: opened.tableId,
    shortCode: opened.shortCode ?? ticket.shortCode,
    savedName: name,
    pending: ticket.pending?.token === send.token ? null : ticket.pending,
    saved: [...ticket.saved, ...cartLinesAsSaved(send.lines)],
    savedSubtotalCents: ticket.savedSubtotalCents + cartSubtotalCents(send.lines),
  };
}

/** Suma líneas al carrito respetando el tope por línea del servidor. */
function mergeLines(
  cart: readonly PosCartLine[],
  extra: readonly PosCartLine[],
): PosCartLine[] {
  const out = cart.map((l) => ({ ...l }));
  for (const line of extra) {
    const i = out.findIndex((l) => l.key === line.key);
    if (i >= 0) out[i] = { ...out[i], qty: clampQty(out[i].qty + line.qty) };
    else out.push({ ...line });
  }
  return out;
}

/**
 * LA CUENTA YA NO ESTÁ. El recolector se llevó este tiquete por quedar
 * vacío media hora (una apertura cuya respuesta se perdió), o alguien lo
 * descartó desde otra caja.
 *
 * No se pierde nada de lo que el cajero tenga marcado: lo guardado por
 * el servidor sí desaparece —ya no existe—, pero el carrito y lo que
 * estuviera en vuelo vuelven a estar por mandar, y el tiquete queda sin
 * identidad para que el siguiente guardado abra uno nuevo.
 */
export function ticketReopened(t: Ticket): Ticket {
  return {
    ...t,
    orderId: null,
    tableId: null,
    shortCode: null,
    savedName: null,
    // El nombre que tenga escrito se conserva y viaja al abrir el nuevo.
    nameDirty: t.customerName.trim().length > 0,
    cart: mergeLines(t.cart, t.pending?.lines ?? []),
    pending: null,
    saved: [],
    savedSubtotalCents: 0,
  };
}

/**
 * Reconcilia lo que hay en pantalla con lo que manda el servidor en cada
 * refresco.
 *
 * Se empareja por `orderId`, no por la clave local: un tiquete que
 * acababa de nacer en la base seguía con su clave `local-N`, así que el
 * refresco no lo encontraba y pintaba una SEGUNDA ficha de la misma
 * cuenta —una con el total viejo y otra con el nuevo—.
 *
 * El servidor manda la verdad de lo GUARDADO. Lo que sólo vive acá —el
 * carrito, el envío en vuelo y el nombre que el cajero está escribiendo—
 * se conserva. El nombre sólo se conserva si LO EDITÓ: si no lo tocó,
 * adopta el del servidor, porque si no una caja le devolvía a la base el
 * nombre viejo que la otra acababa de cambiar.
 */
export function mergeServerTickets(
  current: readonly Ticket[],
  server: readonly SavedTicket[],
): Ticket[] {
  const byOrderId = new Map<string, Ticket>();
  for (const t of current) if (t.orderId) byOrderId.set(t.orderId, t);
  const used = new Set<string>();

  const out: Ticket[] = server.map((s) => {
    const mine = byOrderId.get(s.id);
    const fresh = ticketFromSaved(s);
    if (!mine) return fresh;
    used.add(mine.key);
    return {
      ...fresh,
      // La ficha no cambia de identidad: la pestaña activa sigue siéndolo.
      key: mine.key,
      customerName: mine.nameDirty ? mine.customerName : fresh.customerName,
      nameDirty: mine.nameDirty,
      cart: mine.cart,
      pending: mine.pending,
    };
  });

  for (const t of current) {
    if (used.has(t.key)) continue;
    // Un guardado que el servidor ya no lista: se fue (cobrado o
    // descartado). Sólo se conserva si tiene algo sin confirmar.
    if (t.orderId && t.cart.length === 0 && !t.pending) continue;
    out.push(t);
  }
  return out.length > 0 ? out : [newTicket()];
}
