// EL COBRO DOBLE y lo que vino después de arreglarlo: el reintento que
// confirmaba platos que la base nunca recibió, la ficha duplicada y el
// nombre de la otra caja.
import { describe, expect, it } from "vitest";
import { addToCart, type PosMenuItem } from "./posCart";
import {
  mergeServerTickets,
  newRoundToken,
  newTicket,
  nextSend,
  subtractSent,
  ticketAfterSend,
  ticketFromSaved,
  ticketReopened,
  ticketTotalCents,
  ticketUnitCount,
  ticketWithPending,
  type SavedTicket,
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
  lines: [{
    id: "i1", name: "Tinto campesino", qty: 1, unitCents: 280_000,
    notes: null, modifiers: null, menuItemModifiers: null,
  }],
  ...over,
});

describe("la copia inmutable del envío", () => {
  it("sale del carrito y se puede reintentar tal cual", () => {
    const t = { ...newTicket(), cart: addToCart([], tinto) };
    const send = nextSend(t)!;
    const enVuelo = ticketWithPending(t, send);
    expect(enVuelo.cart).toEqual([]);
    expect(enVuelo.pending).toBe(send);
    // Reintentar devuelve EXACTAMENTE la misma copia y el mismo token.
    expect(nextSend(enVuelo)).toBe(send);
  });

  /**
   * La regresión: se perdió la respuesta del primer tinto, el cajero
   * marcó otro y reintentó. Antes viajaban 2 unidades con el token de 1,
   * el servidor devolvía la ronda vieja y la pantalla daba las dos por
   * guardadas: la cuenta quedaba en $2.800 en vez de $5.600.
   */
  it("lo marcado DESPUÉS del envío perdido no viaja en el reintento", () => {
    const t = { ...newTicket(), cart: addToCart([], tinto) };
    const primero = nextSend(t)!;
    let enVuelo = ticketWithPending(t, primero);
    // El cajero marca otro tinto mientras no vuelve la respuesta.
    enVuelo = { ...enVuelo, cart: addToCart(enVuelo.cart, tinto) };

    const reintento = nextSend(enVuelo)!;
    expect(reintento.token).toBe(primero.token);
    expect(reintento.lines.map((l) => l.qty)).toEqual([1]);

    // Al confirmarse, sólo cuenta como guardada la unidad de la copia.
    const tras = ticketAfterSend(enVuelo, reintento, { orderId: "o1", tableId: "t1" }, null);
    expect(tras.savedSubtotalCents).toBe(280_000);
    expect(tras.pending).toBeNull();
    // Y la otra sigue pendiente de mandar, con un token NUEVO.
    const segundo = nextSend(tras)!;
    expect(segundo.token).not.toBe(primero.token);
    expect(segundo.lines.map((l) => l.qty)).toEqual([1]);
    const fin = ticketAfterSend(ticketWithPending(tras, segundo), segundo, { orderId: "o1", tableId: "t1" }, null);
    expect(fin.savedSubtotalCents).toBe(560_000);
  });

  it("lo que está en vuelo sigue contando en el total y en las unidades", () => {
    const t = ticketWithPending({ ...newTicket(), cart: addToCart([], tinto) }, {
      token: "tok", lines: addToCart([], tinto),
    });
    expect(ticketUnitCount(t)).toBe(1);
    expect(ticketTotalCents(t)).toBe(280_000);
  });

  it("sin nada que mandar no hay envío", () => {
    expect(nextSend(newTicket())).toBeNull();
  });

  it("restar lo enviado nunca deja cantidades negativas", () => {
    const enviado = addToCart(addToCart([], tinto), tinto);
    expect(subtractSent(addToCart([], tinto), enviado)).toEqual([]);
  });

  it("dos tokens seguidos no se repiten", () => {
    expect(newRoundToken()).not.toBe(newRoundToken());
  });
});

describe("el servidor manda sobre lo guardado", () => {
  it("retomar un tiquete ya enviado NO deja nada por mandar otra vez", () => {
    const viejo = { ...ticketFromSaved(saved()), cart: addToCart([], tinto) };
    const [x] = mergeServerTickets([viejo], [saved()]);
    expect(x.saved).toHaveLength(1);
    expect(x.savedSubtotalCents).toBe(280_000);
    expect(x.cart).toHaveLength(1);
  });

  /**
   * La ficha duplicada: el tiquete nació local (`local-1`), la respuesta
   * tardó y el refresco llegó después. Buscando por la clave local no lo
   * encontraba y pintaba una SEGUNDA ficha de la misma cuenta.
   */
  it("un tiquete local que acaba de nacer en la base NO se duplica", () => {
    const reciénNacido = {
      ...newTicket(),
      orderId: "o1",
      tableId: "t1",
      cart: addToCart([], pan),
    };
    const out = mergeServerTickets([reciénNacido], [saved()]);
    expect(out).toHaveLength(1);
    // Conserva su identidad local (la pestaña activa no se mueve)…
    expect(out[0].key).toBe(reciénNacido.key);
    // …los importes del servidor y lo suyo sin mandar.
    expect(out[0].savedSubtotalCents).toBe(280_000);
    expect(out[0].cart).toHaveLength(1);
  });

  it("un envío en vuelo sobrevive al refresco", () => {
    const enVuelo = {
      ...ticketFromSaved(saved()),
      pending: { token: "tok", lines: addToCart([], pan) },
    };
    const [x] = mergeServerTickets([enVuelo], [saved()]);
    expect(x.pending?.token).toBe("tok");
  });

  it("los importes y las líneas vienen del servidor, no del estado viejo", () => {
    const viejo = { ...ticketFromSaved(saved()), saved: [], savedSubtotalCents: 0 };
    const [x] = mergeServerTickets([viejo], [saved({ subtotalCents: 630_000 })]);
    expect(x.savedSubtotalCents).toBe(630_000);
  });

  it("el nombre a medio escribir no lo pisa el refresco", () => {
    const editando = { ...ticketFromSaved(saved()), customerName: "Laurita", nameDirty: true };
    const [x] = mergeServerTickets([editando], [saved()]);
    expect(x.customerName).toBe("Laurita");
    expect(x.savedName).toBe("Laura");
  });

  /**
   * Dos cajas: B renombró, A recibió el refresco sin estar escribiendo y
   * al guardar le devolvía a la base el nombre viejo.
   */
  it("si NO lo estaba escribiendo, adopta el nombre que puso la otra caja", () => {
    const quieto = ticketFromSaved(saved({ customerName: "Laura" }));
    const [x] = mergeServerTickets([quieto], [saved({ customerName: "Camila" })]);
    expect(x.customerName).toBe("Camila");
    expect(x.savedName).toBe("Camila");
    expect(x.nameDirty).toBe(false);
  });

  it("un tiquete cobrado en otra caja sale de la tira", () => {
    const vivo = ticketFromSaved(saved());
    const out = mergeServerTickets([vivo], []);
    expect(out).toHaveLength(1);
    expect(out[0].orderId).toBeNull();
  });

  it("…salvo que tenga algo sin mandar o en vuelo: eso no se tira", () => {
    const conCarrito = { ...ticketFromSaved(saved()), cart: addToCart([], pan) };
    expect(mergeServerTickets([conCarrito], [])[0].cart).toHaveLength(1);
    const enVuelo = { ...ticketFromSaved(saved()), pending: { token: "t", lines: addToCart([], pan) } };
    expect(mergeServerTickets([enVuelo], [])[0].pending).not.toBeNull();
  });

  it("un tiquete que sólo vive acá sobrevive al refresco", () => {
    const local = { ...newTicket(), cart: addToCart([], pan) };
    const out = mergeServerTickets([local], [saved()]);
    expect(out.map((x) => x.orderId)).toEqual(["o1", null]);
  });

  it("sin nada abierto queda un tiquete en blanco, nunca cero", () => {
    expect(mergeServerTickets([], [])).toHaveLength(1);
  });
});

describe("el recolector se llevó el tiquete", () => {
  it("lo marcado vuelve al carrito y el tiquete queda sin identidad", () => {
    const t = {
      ...ticketFromSaved(saved()),
      cart: addToCart([], pan),
      pending: { token: "tok", lines: addToCart([], tinto) },
    };
    const x = ticketReopened(t);
    expect(x.orderId).toBeNull();
    expect(x.tableId).toBeNull();
    expect(x.shortCode).toBeNull();
    expect(x.pending).toBeNull();
    // Nada se pierde: lo del carrito y lo que estaba en vuelo.
    expect(x.cart.map((l) => l.name).sort()).toEqual(["Almojábana", "Tinto campesino"]);
    // Lo que el servidor tenía guardado sí desaparece: ya no existe.
    expect(x.saved).toEqual([]);
    expect(x.savedSubtotalCents).toBe(0);
  });

  it("si la misma línea estaba en los dos lados, se suman", () => {
    const t = {
      ...newTicket(),
      cart: addToCart([], tinto),
      pending: { token: "tok", lines: addToCart([], tinto) },
    };
    expect(ticketReopened(t).cart.map((l) => l.qty)).toEqual([2]);
  });

  it("el nombre escrito se conserva y viaja al abrir el nuevo", () => {
    const t = { ...ticketFromSaved(saved({ customerName: "Laura" })), cart: addToCart([], pan) };
    const x = ticketReopened(t);
    expect(x.customerName).toBe("Laura");
    expect(x.nameDirty).toBe(true);
    expect(x.savedName).toBeNull();
  });
});
