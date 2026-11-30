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
import type { OpStep } from "./posResponse";
import { computeDiscountCents } from "@/lib/discountMath";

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
  /**
   * Lo guardado, en BRUTO y con las reglas de la cuenta aparte, para que
   * la pantalla pueda proyectar una línea nueva igual que el servidor:
   * el descuento es un porcentaje sobre el subtotal entero, así que
   * sumarle el precio pelado a un neto daba un total que el checkout no
   * reconocía.
   */
  grossSubtotalCents: number;
  taxOnTopCents: number;
  discountPct: number | null;
  /** Comida ya pagada (pagos aprobados menos su propina). */
  paidFoodCents: number;
  lines: TicketLine[];
  /** Los tokens de las rondas YA confirmadas de esta cuenta. */
  roundTokens: string[];
};

/** Qué hacer cuando la operación se confirme. */
export type TicketThen = "stay" | "next" | "charge";

/**
 * LA OPERACIÓN EN VUELO — una SECUENCIA de pasos con memoria.
 *
 * `lines` es una copia inmutable: el reintento manda exactamente eso,
 * con el mismo token. `done` es el último paso que el servidor CONFIRMÓ,
 * y un reintento arranca en el siguiente, nunca desde el principio: sin
 * eso, un reintento daba por resuelto un cambio de nombre cuyo PATCH no
 * había llegado.
 *
 *   - `running`:    hay una petición en vuelo. TODA la caja congelada.
 *   - `uncertain`:  no hubo respuesta del handler (red, plazo, 5xx, un
 *     401 de sesión, un 200 que no es lo que esperábamos). El lote sigue
 *     congelado y la única salida es «Reintentar» con el mismo token: la
 *     petición original pudo confirmarse después.
 *   - `confirming`: el total de la cuenta en el servidor no es el que el
 *     cajero vio. No se navega hasta que lo acepte.
 *   - `navigating`: el cobro está abierto. NO se descongela: la pantalla
 *     se desmonta al navegar, y si la navegación no llega hay un aviso
 *     con «Reintentar», nunca una caja editable.
 */
export type TicketOp = {
  /** Guardar/cobrar, o descartar: las dos congelan igual. */
  kind: "save" | "discard";
  state: "running" | "uncertain" | "confirming" | "navigating";
  token: string;
  lines: PosCartLine[];
  name: string | null;
  then: TicketThen;
  /** El último paso CONFIRMADO por el servidor. */
  done: OpStep | null;
  /** El total que el cajero tenía a la vista al tocar Cobrar. */
  shownTotalCents: number;
  /** Lo que respondió el servidor, cuando difiere de lo anterior. */
  serverTotalCents: number | null;
  /** Ya se reintentó solo una vez; de ahí en adelante lo pide el cajero. */
  autoRetried: boolean;
  /**
   * El paso de la ronda estuvo incierto alguna vez con este token. A
   * partir de ahí sólo una respuesta POSTERIOR a la consulta del token
   * puede resolverlo: un rechazo que sale antes (sesión, caja apagada,
   * comercio) no sabe nada del intento que se perdió.
   */
  roundEverUncertain: boolean;
  /** Por qué quedó incierto, para decírselo al cajero. */
  uncertainReason: "session" | "pos_off" | "offline" | "unknown" | null;
  /** La navegación al cobro no llegó: hay que ofrecer reintentarla. */
  navFailed: boolean;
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
  /** Las reglas y los importes de la cuenta, para proyectar igual. */
  grossSubtotalCents: number;
  taxOnTopCents: number;
  discountPct: number | null;
  paidFoodCents: number;
  /** La operación en vuelo, si la hay. */
  op: TicketOp | null;
  /** El último motivo de rechazo, para enseñarlo junto al carrito. */
  rejected: string | null;
  /** Su código, para ofrecer la salida que corresponda. */
  rejectedCode: string | null;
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
    grossSubtotalCents: 0,
    taxOnTopCents: 0,
    discountPct: null,
    paidFoodCents: 0,
    op: null,
    rejected: null,
    rejectedCode: null,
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
    grossSubtotalCents: t.grossSubtotalCents,
    taxOnTopCents: t.taxOnTopCents,
    discountPct: t.discountPct,
    paidFoodCents: t.paidFoodCents,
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

/**
 * Total a la vista: lo que el checkout va a pedir. UNA sola suma, la
 * misma para la ficha y el detalle, y con las MISMAS reglas que aplica
 * el servidor — el descuento sobre el subtotal entero, el impuesto
 * añadido encima y lo ya pagado de comida restado al final.
 */
export function ticketTotalCents(t: Ticket): number {
  const gross = t.grossSubtotalCents + cartSubtotalCents(ticketPendingLines(t));
  const net = Math.max(0, gross - computeDiscountCents(gross, t.discountPct)) + t.taxOnTopCents;
  return Math.max(0, net - t.paidFoodCents);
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
  | {
      type: "begin";
      token: string;
      name: string | null;
      then: TicketThen;
      shownTotalCents: number;
    }
  /** El cajero tocó Descartar: también congela. */
  | { type: "beginDiscard"; token: string }
  /** Un paso que el servidor CONFIRMÓ. Avanza `done`. */
  | { type: "stepDone"; token: string; step: "open"; orderId: string; tableId: string; shortCode: string | null }
  | { type: "stepDone"; token: string; step: "rename" }
  | { type: "stepDone"; token: string; step: "round" }
  | { type: "stepDone"; token: string; step: "total"; outstandingCents: number }
  /** La operación terminó sin más pasos. */
  | { type: "finished"; token: string }
  /** El cajero aceptó el total vigente. */
  | { type: "confirmTotal"; token: string }
  /** No lo aceptó: no se cobra, pero lo guardado sigue guardado. */
  | { type: "cancelTotal"; token: string }
  /** La navegación al cobro no llegó. */
  | { type: "navigationFailed"; token: string }
  /** 4xx del handler con código conocido: el lote vuelve al carrito. */
  | { type: "rejected"; token: string; reason: string; code?: string }
  /** Sin respuesta del handler: el lote se queda esperando. */
  | {
      type: "uncertain";
      token: string;
      reason: "session" | "pos_off" | "offline" | "unknown";
    }
  /** El lote vuelve al carrito y se lleva a una ficha nueva. */
  | { type: "moveToNewTicket"; token: string }
  /** «Reintentar»: la MISMA copia, el MISMO token, desde `done`. */
  | { type: "retry"; token: string }
  /** La cuenta ya no está abierta. */
  | { type: "gone"; token: string; reason: string }
  /** El servidor dice qué tokens ya tiene confirmados esta cuenta. */
  | { type: "serverConfirmed"; tokens: readonly string[] };

const FRESH_OP = {
  state: "running" as const,
  done: null,
  serverTotalCents: null,
  autoRetried: false,
  navFailed: false,
  roundEverUncertain: false,
  uncertainReason: null,
};

export function reduceTicket(t: Ticket, e: TicketEvent): Ticket {
  switch (e.type) {
    case "begin":
      // Una a la vez: si ya hay operación, el evento no existe.
      if (t.op) return t;
      return {
        ...t,
        cart: [],
        rejected: null,
        rejectedCode: null,
        op: {
          ...FRESH_OP,
          kind: "save",
          token: e.token,
          lines: t.cart,
          name: e.name,
          then: e.then,
          shownTotalCents: e.shownTotalCents,
        },
      };

    case "beginDiscard":
      if (t.op) return t;
      return {
        ...t,
        rejected: null,
        rejectedCode: null,
        op: {
          ...FRESH_OP,
          kind: "discard",
          token: e.token,
          lines: [],
          name: t.savedName,
          then: "stay",
          shownTotalCents: 0,
        },
      };

    case "stepDone": {
      if (t.op?.token !== e.token) return t;
      const op = t.op;
      if (e.step === "open") {
        // La identidad se guarda YA: si un paso posterior se rechaza, el
        // reintento usa esta cuenta en vez de abrir otra.
        // La apertura ya llevaba el nombre, así que queda puesto.
        return {
          ...t,
          orderId: e.orderId,
          tableId: e.tableId,
          shortCode: e.shortCode ?? t.shortCode,
          savedName: op.name,
          nameDirty: false,
          op: { ...op, done: "open" },
        };
      }
      if (e.step === "rename") {
        return { ...t, savedName: op.name, nameDirty: false, op: { ...op, done: "rename" } };
      }
      if (e.step === "round") {
        // Lo enviado pasa a guardado y SALE del lote, para que no se
        // cuente dos veces mientras corren los pasos que faltan.
        return {
          ...t,
          saved: [...t.saved, ...cartLinesAsSaved(op.lines)],
          grossSubtotalCents: t.grossSubtotalCents + cartSubtotalCents(op.lines),
          op: { ...op, done: "round", lines: [] },
        };
      }
      // total: ¿lo que va a cobrar el checkout es lo que el cajero vio?
      return {
        ...t,
        op:
          e.outstandingCents === op.shownTotalCents
            ? { ...op, done: "total", state: "navigating" }
            : { ...op, done: "total", state: "confirming", serverTotalCents: e.outstandingCents },
      };
    }

    case "finished":
      if (t.op?.token !== e.token) return t;
      return { ...t, op: null };

    case "confirmTotal":
      if (t.op?.token !== e.token || t.op.state !== "confirming") return t;
      return { ...t, op: { ...t.op, state: "navigating" } };

    case "cancelTotal":
      // No se cobra, pero la venta está guardada: sólo se suelta la
      // caja. Quien llama refresca, y el importe visible pasa a ser el
      // del servidor —el que acaba de enseñarse—: dejar el viejo
      // invitaba a tocar Cobrar otra vez y a ver el mismo aviso.
      if (t.op?.token !== e.token || t.op.state !== "confirming") return t;
      return { ...t, op: null };

    case "navigationFailed":
      if (t.op?.token !== e.token || t.op.state !== "navigating") return t;
      return { ...t, op: { ...t.op, navFailed: true } };

    case "rejected": {
      if (t.op?.token !== e.token) return t;
      // Vuelve ENTERO y editable. El carrito está vacío por invariante
      // (no se puede marcar nada durante una operación), así que no hay
      // nada que fusionar ni ninguna cantidad que recortar. Si la ronda
      // ya se había confirmado, el lote está vacío y sólo queda el aviso.
      return {
        ...t,
        cart: t.op.lines,
        op: null,
        rejected: e.reason,
        rejectedCode: e.code ?? null,
      };
    }

    case "uncertain":
      if (t.op?.token !== e.token || t.op.state !== "running") return t;
      return {
        ...t,
        op: {
          ...t.op,
          state: "uncertain",
          uncertainReason: e.reason,
          // A partir de acá, sólo el servidor resuelve este lote.
          roundEverUncertain: t.op.roundEverUncertain || t.op.done !== "round",
        },
      };

    case "moveToNewTicket":
      // La cuenta ya no admite platos (factura emitida). Lo marcado se
      // va entero a un tiquete en blanco y esta ficha se queda como
      // está en la base.
      if (t.op?.token !== e.token) return t;
      return { ...t, cart: t.op.lines, op: null, rejected: null, rejectedCode: null };

    case "retry":
      if (t.op?.token !== e.token) return t;
      return { ...t, op: { ...t.op, state: "running", autoRetried: true, navFailed: false } };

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
        grossSubtotalCents: 0,
        taxOnTopCents: 0,
        discountPct: null,
        paidFoodCents: 0,
        op: null,
        rejected: e.reason,
        rejectedCode: null,
      };
    }

    case "serverConfirmed":
      // El refresco trae la verdad: si el lote que esperábamos ya está
      // guardado, se deja de esperar. Lo guardado llega por el merge, así
      // que no se vuelve a sumar.
      if (!t.op || t.op.state !== "uncertain" || !e.tokens.includes(t.op.token)) return t;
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
      rejectedCode: mine.rejectedCode,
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
