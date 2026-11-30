// LA MÁQUINA DE LA CAJA: estado + evento → estado. Una operación a la
// vez, y mientras tanto el tiquete está congelado. Tres rondas de
// revisión encontraron fallos distintos que salían de dejar editar con
// algo en vuelo; acá se fija cada transición.
import { describe, expect, it } from "vitest";
import { addToCart, type PosMenuItem } from "./posCart";
import {
  mergeServerTickets,
  newRoundToken,
  newTicket,
  reduceTicket,
  ticketFromSaved,
  ticketFrozen,
  ticketIsEmpty,
  ticketPendingLines,
  ticketTotalCents,
  ticketUnitCount,
  type SavedTicket,
  type Ticket,
} from "./posTickets";

const tinto: PosMenuItem = {
  id: "m1", categoryId: "c1", name: "Tinto campesino",
  priceCents: 280_000, available: true, modifiers: [],
};
const pan: PosMenuItem = {
  id: "m2", categoryId: "c1", name: "Almojábana",
  priceCents: 350_000, available: true, modifiers: [],
};

const saved = (over: Partial<SavedTicket> = {}): SavedTicket => ({
  id: "o1", tableId: "t1", shortCode: "AAA111", customerName: "Laura",
  subtotalCents: 280_000, taxCents: 0, discountCents: 0,
  roundTokens: [],
  lines: [{
    id: "i1", name: "Tinto campesino", qty: 1, unitCents: 280_000,
    notes: null, modifiers: null, menuItemModifiers: null,
  }],
  ...over,
});

/** Un tiquete con un tinto en el carrito y una operación empezada. */
function enVuelo(extra: Partial<Ticket> = {}) {
  const t: Ticket = { ...newTicket(), cart: addToCart([], tinto), ...extra };
  return reduceTicket(t, { type: "begin", token: "tok", name: "Laura", then: "next" });
}

describe("empezar una operación congela el carrito", () => {
  it("lo que había pasa al lote y el carrito queda vacío", () => {
    const t = enVuelo();
    expect(t.op).toMatchObject({ state: "sending", token: "tok", then: "next" });
    expect(t.op!.lines.map((l) => l.name)).toEqual(["Tinto campesino"]);
    expect(t.cart).toEqual([]);
    expect(ticketFrozen(t)).toBe(true);
  });

  it("el total y las unidades siguen contando el lote", () => {
    const t = enVuelo();
    expect(ticketTotalCents(t)).toBe(280_000);
    expect(ticketUnitCount(t)).toBe(1);
    expect(ticketPendingLines(t)).toHaveLength(1);
  });

  it("una segunda operación no empieza: una a la vez", () => {
    const t = enVuelo();
    const otra = reduceTicket(t, { type: "begin", token: "otro", name: null, then: "charge" });
    expect(otra).toBe(t);
  });
});

describe("desenlace 2xx: confirmado", () => {
  it("el lote pasa a guardado y el tiquete se descongela", () => {
    const t = reduceTicket(enVuelo(), {
      type: "confirmed", token: "tok", orderId: "o1", tableId: "t1", shortCode: "AAA111",
    });
    expect(t.op).toBeNull();
    expect(ticketFrozen(t)).toBe(false);
    expect(t.saved).toHaveLength(1);
    expect(t.savedSubtotalCents).toBe(280_000);
    expect(t.orderId).toBe("o1");
    expect(t.savedName).toBe("Laura");
    expect(t.nameDirty).toBe(false);
    expect(ticketTotalCents(t)).toBe(280_000);
  });

  it("una confirmación con OTRO token no toca nada", () => {
    const t = enVuelo();
    expect(reduceTicket(t, { type: "confirmed", token: "viejo", orderId: "o9", tableId: "t9" }))
      .toBe(t);
  });
});

describe("desenlace 4xx definitivo: el lote vuelve entero", () => {
  it("vuelve al carrito, editable y con el motivo a la vista", () => {
    const t = reduceTicket(enVuelo(), { type: "rejected", token: "tok", reason: "Agotado" });
    expect(t.op).toBeNull();
    expect(ticketFrozen(t)).toBe(false);
    expect(t.cart.map((l) => l.qty)).toEqual([1]);
    expect(t.rejected).toBe("Agotado");
    expect(t.saved).toEqual([]);
  });

  /** El recorte de 30 a 20 que encontró la revisión: ya no puede pasar. */
  it("no se recorta ninguna unidad: el carrito estaba vacío por invariante", () => {
    const quince = { ...newTicket(), cart: addToCart([], tinto, { qty: 15 }) };
    const vuelo = reduceTicket(quince, { type: "begin", token: "tok", name: null, then: "next" });
    // No se puede marcar nada más mientras hay operación.
    const t = reduceTicket(vuelo, { type: "rejected", token: "tok", reason: "x" });
    expect(t.cart.map((l) => l.qty)).toEqual([15]);
  });

  it("empezar de nuevo borra el motivo anterior", () => {
    const rechazado = reduceTicket(enVuelo(), { type: "rejected", token: "tok", reason: "Agotado" });
    const otra = reduceTicket(rechazado, { type: "begin", token: "tok2", name: null, then: "next" });
    expect(otra.rejected).toBeNull();
  });
});

describe("desenlace incierto: el lote espera", () => {
  it("se queda congelado, con el mismo token y la misma copia", () => {
    const t = reduceTicket(enVuelo(), { type: "uncertain", token: "tok" });
    expect(t.op).toMatchObject({ state: "uncertain", token: "tok" });
    expect(t.op!.lines.map((l) => l.qty)).toEqual([1]);
    expect(t.cart).toEqual([]);
    expect(ticketFrozen(t)).toBe(true);
  });

  it("«Reintentar» no cambia la copia ni el token, y marca el intento", () => {
    const esperando = reduceTicket(enVuelo(), { type: "uncertain", token: "tok" });
    const t = reduceTicket(esperando, { type: "retry", token: "tok" });
    expect(t.op).toMatchObject({ state: "sending", token: "tok", autoRetried: true });
    expect(t.op!.lines).toEqual(esperando.op!.lines);
  });

  it("y si el reintento confirma, se guarda UNA vez", () => {
    const esperando = reduceTicket(enVuelo(), { type: "uncertain", token: "tok" });
    const t = reduceTicket(reduceTicket(esperando, { type: "retry", token: "tok" }), {
      type: "confirmed", token: "tok", orderId: "o1", tableId: "t1",
    });
    expect(t.saved).toHaveLength(1);
    expect(t.savedSubtotalCents).toBe(280_000);
  });
});

describe("la cuenta ya no está", () => {
  it("el lote vuelve tal cual y el tiquete pierde su identidad", () => {
    const t = reduceTicket(enVuelo(), { type: "gone", token: "tok", reason: "Ya no está" });
    expect(t.orderId).toBeNull();
    expect(t.tableId).toBeNull();
    expect(t.shortCode).toBeNull();
    expect(t.cart.map((l) => l.qty)).toEqual([1]);
    expect(t.saved).toEqual([]);
    expect(t.savedSubtotalCents).toBe(0);
    expect(t.op).toBeNull();
  });

  it("el nombre escrito se conserva y vuelve a viajar", () => {
    const t = reduceTicket(enVuelo(), { type: "gone", token: "tok", reason: "Ya no está" });
    expect(t.nameDirty).toBe(true);
  });
});

describe("el refresco dice qué tokens ya están guardados", () => {
  /** El importe duplicado que encontró la revisión. */
  it("un lote incierto que YA estaba confirmado deja de esperar", () => {
    const esperando = reduceTicket(enVuelo(), { type: "uncertain", token: "tok" });
    const t = reduceTicket(esperando, { type: "serverConfirmed", tokens: ["tok"] });
    expect(t.op).toBeNull();
    // No se suma dos veces: lo guardado llega por el merge del servidor.
    expect(t.saved).toEqual([]);
    expect(ticketTotalCents(t)).toBe(0);
  });

  it("si no está en la lista, sigue esperando", () => {
    const esperando = reduceTicket(enVuelo(), { type: "uncertain", token: "tok" });
    expect(reduceTicket(esperando, { type: "serverConfirmed", tokens: ["otro"] })).toBe(esperando);
  });

  it("en el merge, el lote confirmado no duplica el importe", () => {
    const local = {
      ...ticketFromSaved(saved()),
      op: {
        state: "uncertain" as const, token: "tok", lines: addToCart([], tinto),
        name: null, then: "next" as const, autoRetried: true,
      },
    };
    const [x] = mergeServerTickets([local], [saved({ roundTokens: ["tok"] })]);
    expect(x.op).toBeNull();
    expect(ticketTotalCents(x)).toBe(280_000);
  });

  it("y si el servidor todavía no lo tiene, el lote sobrevive al refresco", () => {
    const local = {
      ...ticketFromSaved(saved()),
      op: {
        state: "uncertain" as const, token: "tok", lines: addToCart([], pan),
        name: null, then: "next" as const, autoRetried: true,
      },
    };
    const [x] = mergeServerTickets([local], [saved()]);
    expect(x.op?.token).toBe("tok");
    expect(ticketTotalCents(x)).toBe(280_000 + 350_000);
  });
});

describe("el refresco y las fichas", () => {
  it("un tiquete local que acaba de nacer en la base NO se duplica", () => {
    const reciénNacido = { ...newTicket(), orderId: "o1", tableId: "t1", cart: addToCart([], pan) };
    const out = mergeServerTickets([reciénNacido], [saved()]);
    expect(out).toHaveLength(1);
    expect(out[0].key).toBe(reciénNacido.key);
    expect(out[0].savedSubtotalCents).toBe(280_000);
    expect(out[0].cart).toHaveLength(1);
  });

  it("el nombre a medio escribir no lo pisa el refresco", () => {
    const editando = { ...ticketFromSaved(saved()), customerName: "Laurita", nameDirty: true };
    expect(mergeServerTickets([editando], [saved()])[0].customerName).toBe("Laurita");
  });

  it("si NO lo estaba escribiendo, adopta el de la otra caja", () => {
    const quieto = ticketFromSaved(saved({ customerName: "Laura" }));
    const [x] = mergeServerTickets([quieto], [saved({ customerName: "Camila" })]);
    expect(x.customerName).toBe("Camila");
    expect(x.savedName).toBe("Camila");
  });

  it("un tiquete cobrado en otra caja sale de la tira", () => {
    const out = mergeServerTickets([ticketFromSaved(saved())], []);
    expect(out).toHaveLength(1);
    expect(out[0].orderId).toBeNull();
  });

  it("…salvo que tenga algo sin mandar o en vuelo", () => {
    const conCarrito = { ...ticketFromSaved(saved()), cart: addToCart([], pan) };
    expect(mergeServerTickets([conCarrito], [])[0].cart).toHaveLength(1);
    const vuelo = enVuelo();
    expect(mergeServerTickets([{ ...vuelo, orderId: "o1" }], [])[0].op).not.toBeNull();
  });

  it("sin nada abierto queda un tiquete en blanco, nunca cero", () => {
    expect(mergeServerTickets([], [])).toHaveLength(1);
    expect(ticketIsEmpty(mergeServerTickets([], [])[0])).toBe(true);
  });
});

describe("el token", () => {
  it("dos seguidos no se repiten", () => {
    expect(newRoundToken()).not.toBe(newRoundToken());
  });
});

describe("la identidad se guarda en cuanto el tiquete existe", () => {
  it("un rechazo posterior NO borra el id de la cuenta ya abierta", () => {
    const abierto = reduceTicket(enVuelo(), {
      type: "opened", orderId: "o1", tableId: "t1", shortCode: "AAA111",
    });
    const t = reduceTicket(abierto, { type: "rejected", token: "tok", reason: "Agotado" });
    // El reintento usa ESTA cuenta en vez de abrir otra y dejar residuo.
    expect(t.orderId).toBe("o1");
    expect(t.tableId).toBe("t1");
    expect(t.cart).toHaveLength(1);
  });

  it("un desenlace incierto tampoco", () => {
    const abierto = reduceTicket(enVuelo(), {
      type: "opened", orderId: "o1", tableId: "t1", shortCode: null,
    });
    expect(reduceTicket(abierto, { type: "uncertain", token: "tok" }).orderId).toBe("o1");
  });

  it("el nombre confirmado deja de estar sucio", () => {
    const sucio = { ...enVuelo(), nameDirty: true };
    const t = reduceTicket(sucio, { type: "renamed", name: "Laura" });
    expect(t.savedName).toBe("Laura");
    expect(t.nameDirty).toBe(false);
  });
});
