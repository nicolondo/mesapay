// LA CAJA HACE UNA OPERACIÓN A LA VEZ.
//
// Guardar, cobrar, abrir, renombrar y descartar son síncronas para el
// cajero: mientras una está en vuelo no se marca ni se quita nada, no se
// edita el nombre y no se cobra. Lo que se mandó ES el carrito,
// congelado — no conviven «líneas sin confirmar» con un carrito que
// sigue aceptando cambios. Tres rondas de revisión encontraron fallos
// distintos que salían todos de ahí.
//
// La máquina es esta función pura: estado + evento → estado. La pantalla
// sólo la pinta. Un evento que llega con el token de una operación que
// ya no está (una respuesta vieja) no hace nada.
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
  /** Los tokens de las rondas YA confirmadas de esta cuenta. */
  roundTokens: string[];
};

/** Qué hacer cuando la operación se confirme. */
export type TicketThen = "stay" | "next" | "charge";

/**
 * LA OPERACIÓN EN VUELO. `lines` es una copia inmutable: el reintento
 * manda exactamente esto, con el mismo token.
 *
 *   - `sending`:   viajando. La pantalla entera está congelada.
 *   - `uncertain`: no hubo respuesta (red, timeout, 5xx). El lote sigue
 *     congelado y la única acción es «Reintentar»: la petición original
 *     pudo confirmarse después, así que ni se devuelve al carrito ni se
 *     le da un token nuevo.
 */
export type TicketOp = {
  state: "sending" | "uncertain";
  token: string;
  lines: PosCartLine[];
  name: string | null;
  then: TicketThen;
  /** Ya se reintentó solo una vez; a partir de ahí lo pide el cajero. */
  autoRetried: boolean;
};

export type Ticket = {
  /** Clave local y estable, también para los guardados. */
  key: string;
  /** Null mientras el tiquete sólo exista en esta pantalla. */
  orderId: string | null;
  /** La fila oculta `kind = pos` sobre la que vive la orden. */
  tableId: string | null;
  shortCode: string | null;
  customerName: string;
  /** ¿El cajero TOCÓ el nombre? Sólo entonces lo suyo manda. */
  nameDirty: boolean;
  /** El nombre tal como quedó en la BASE. */
  savedName: string | null;
  /** Lo que todavía no se mandó. Vacío mientras hay operación. */
  cart: PosCartLine[];
  /** Lo ya guardado (sólo lectura acá: se corrige desde el cobro). */
  saved: TicketLine[];
  savedSubtotalCents: number;
  /** La operación en vuelo, si la hay. */
  op: TicketOp | null;
  /** El último motivo de rechazo, para enseñarlo junto al carrito. */
  rejected: string | null;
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
    saved: [],
    savedSubtotalCents: 0,
    op: null,
    rejected: null,
  };
}

export function ticketFromSaved(t: SavedTicket): Ticket {
  return {
    ...newTicket(),
    key: t.id,
    orderId: t.id,
    tableId: t.tableId,
    shortCode: t.shortCode,
    customerName: t.customerName ?? "",
    savedName: t.customerName ?? null,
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

// ── Lo que se ve ─────────────────────────────────────────────────────

/** Las líneas que el cajero ve como «por cobrar»: carrito u operación. */
export function ticketPendingLines(t: Ticket): PosCartLine[] {
  return t.op ? t.op.lines : t.cart;
}

/** Unidades a la vista. UNA sola suma, la misma para la ficha y el detalle. */
export function ticketUnitCount(t: Ticket): number {
  const units = (lines: readonly { qty: number }[]) => lines.reduce((s, l) => s + l.qty, 0);
  return units(t.saved) + units(ticketPendingLines(t));
}

/** Total a la vista. UNA sola suma, la misma para la ficha y el detalle. */
export function ticketTotalCents(t: Ticket): number {
  return t.savedSubtotalCents + cartSubtotalCents(ticketPendingLines(t));
}

export function ticketIsEmpty(t: Ticket): boolean {
  return t.saved.length === 0 && t.cart.length === 0 && !t.op;
}

/** ¿Este tiquete se puede tocar? No, mientras tenga una operación. */
export function ticketFrozen(t: Ticket): boolean {
  return t.op !== null;
}

/** Las líneas enviadas, vistas como guardadas hasta el próximo refresco. */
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

// ── La máquina ───────────────────────────────────────────────────────

export type TicketEvent =
  /** El cajero tocó Guardar o Cobrar: el carrito se congela. */
  | { type: "begin"; token: string; name: string | null; then: TicketThen }
  /**
   * El tiquete ya existe en la base. Se guarda en cuanto se abre y no
   * al confirmar el lote: si la ronda se rechaza después, el reintento
   * tiene que usar ESTA cuenta y no abrir otra.
   */
  | { type: "opened"; orderId: string; tableId: string; shortCode: string | null }
  /** El nombre quedó puesto en la base. */
  | { type: "renamed"; name: string | null }
  /** 2xx: lo enviado queda guardado. */
  | { type: "confirmed"; token: string; orderId: string; tableId: string; shortCode?: string | null }
  /** 4xx definitivo: el lote vuelve ÍNTEGRO al carrito, editable. */
  | { type: "rejected"; token: string; reason: string }
  /** Sin respuesta, timeout o 5xx: el lote se queda esperando. */
  | { type: "uncertain"; token: string }
  /** «Reintentar»: la MISMA copia con el MISMO token. */
  | { type: "retry"; token: string }
  /** La cuenta ya no está abierta: el lote vuelve y se pierde su id. */
  | { type: "gone"; token: string; reason: string }
  /** El servidor dice qué tokens ya tiene confirmados esta cuenta. */
  | { type: "serverConfirmed"; tokens: readonly string[] };

export function reduceTicket(t: Ticket, e: TicketEvent): Ticket {
  switch (e.type) {
    case "begin":
      // Una a la vez: si ya hay operación, el evento no existe.
      if (t.op) return t;
      return {
        ...t,
        cart: [],
        rejected: null,
        op: {
          state: "sending",
          token: e.token,
          lines: t.cart,
          name: e.name,
          then: e.then,
          autoRetried: false,
        },
      };

    case "opened":
      return { ...t, orderId: e.orderId, tableId: e.tableId, shortCode: e.shortCode };

    case "renamed":
      return { ...t, savedName: e.name, nameDirty: false };

    case "confirmed": {
      if (t.op?.token !== e.token) return t;
      const { lines, name } = t.op;
      return {
        ...t,
        orderId: e.orderId,
        tableId: e.tableId,
        shortCode: e.shortCode ?? t.shortCode,
        // Sólo se limpia para la versión del nombre que el servidor
        // confirmó; como no se puede editar durante la operación, es la
        // que está en pantalla.
        savedName: name,
        nameDirty: false,
        saved: [...t.saved, ...cartLinesAsSaved(lines)],
        savedSubtotalCents: t.savedSubtotalCents + cartSubtotalCents(lines),
        op: null,
      };
    }

    case "rejected":
      if (t.op?.token !== e.token) return t;
      // Vuelve ENTERO y editable. El carrito está vacío por invariante
      // (no se puede marcar nada durante una operación), así que no hay
      // nada que fusionar ni ninguna cantidad que recortar.
      return { ...t, cart: t.op.lines, op: null, rejected: e.reason };

    case "uncertain":
      if (t.op?.token !== e.token || t.op.state === "uncertain") return t;
      return { ...t, op: { ...t.op, state: "uncertain" } };

    case "retry":
      if (t.op?.token !== e.token) return t;
      return { ...t, op: { ...t.op, state: "sending", autoRetried: true } };

    case "gone": {
      if (t.op?.token !== e.token) return t;
      const { lines, name } = t.op;
      return {
        ...t,
        orderId: null,
        tableId: null,
        shortCode: null,
        savedName: null,
        nameDirty: (name ?? "").length > 0,
        cart: lines,
        saved: [],
        savedSubtotalCents: 0,
        op: null,
        rejected: e.reason,
      };
    }

    case "serverConfirmed":
      // El refresco trae la verdad: si el lote que esperábamos ya está
      // guardado, se deja de esperar. Lo guardado llega por el merge, así
      // que no se vuelve a sumar.
      if (!t.op || !e.tokens.includes(t.op.token)) return t;
      return { ...t, op: null, savedName: t.op.name, nameDirty: false };
  }
}

/**
 * Reconcilia lo que hay en pantalla con lo que manda el servidor.
 *
 * Se empareja por `orderId`, no por la clave local, y la ficha conserva
 * su identidad para que la pestaña activa no se mueva. El servidor manda
 * sobre lo guardado; el carrito, la operación en vuelo y el nombre que
 * el cajero esté escribiendo se conservan. El nombre sólo se conserva si
 * LO EDITÓ: si está limpio adopta el del servidor, porque si no una caja
 * le devolvía a la base el nombre que la otra acababa de poner.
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
    const merged: Ticket = {
      ...fresh,
      key: mine.key,
      customerName: mine.nameDirty ? mine.customerName : fresh.customerName,
      nameDirty: mine.nameDirty,
      cart: mine.cart,
      op: mine.op,
      rejected: mine.rejected,
    };
    return reduceTicket(merged, { type: "serverConfirmed", tokens: s.roundTokens });
  });

  for (const t of current) {
    if (used.has(t.key)) continue;
    // Un guardado que el servidor ya no lista: se fue (cobrado o
    // descartado). Sólo se conserva si tiene algo sin confirmar.
    if (t.orderId && t.cart.length === 0 && !t.op) continue;
    out.push(t);
  }
  return out.length > 0 ? out : [newTicket()];
}
