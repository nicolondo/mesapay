// EL COBRO DOBLE. Lo que el revisor reprodujo en Chromium: guardar un
// Tinto, retomar el tiquete y pulsar Cobrar dejaba DOS rondas con el
// mismo plato. La causa estaba acá: lo enviado seguía en el carrito y
// el refresco del servidor no entraba al estado.
import { describe, expect, it } from "vitest";
import { addToCart, type PosMenuItem } from "./posCart";
import {
  mergeServerTickets,
  newRoundToken,
  newTicket,
  subtractSent,
  ticketAfterSend,
  ticketFromSaved,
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

describe("lo enviado sale del carrito", () => {
  it("un tiquete recién guardado queda sin nada por mandar", () => {
    const t = { ...newTicket(), cart: addToCart([], tinto) };
    const after = ticketAfterSend(t, t.cart, { orderId: "o1", tableId: "t1" }, null);
    expect(after.cart).toEqual([]);
    expect(after.saved).toHaveLength(1);
    expect(after.savedSubtotalCents).toBe(280_000);
  });

  it("lo que el cajero marcó MIENTRAS viajaba la ronda se conserva", () => {
    const enviado = addToCart([], tinto);
    // El cajero siguió marcando con la petición en el aire.
    const mientras = addToCart(addToCart(enviado, tinto), pan);
    const t = { ...newTicket(), cart: mientras };
    const after = ticketAfterSend(t, enviado, { orderId: "o1", tableId: "t1" }, null);
    expect(after.cart.map((l) => [l.name, l.qty])).toEqual([
      ["Tinto campesino", 1],
      ["Almojábana", 1],
    ]);
    expect(after.savedSubtotalCents).toBe(280_000);
  });

  it("restar lo enviado nunca deja cantidades negativas", () => {
    const enviado = addToCart(addToCart([], tinto), tinto);
    expect(subtractSent(addToCart([], tinto), enviado)).toEqual([]);
  });

  it("el token del envío se suelta al confirmarse", () => {
    const t = { ...newTicket(), cart: addToCart([], tinto), roundToken: "tok" };
    expect(ticketAfterSend(t, t.cart, { orderId: "o1", tableId: "t1" }, null).roundToken).toBeNull();
  });

  it("dos tokens seguidos no se repiten", () => {
    expect(newRoundToken()).not.toBe(newRoundToken());
  });
});

describe("el servidor manda sobre lo guardado", () => {
  it("retomar un tiquete ya enviado NO deja nada por mandar otra vez", () => {
    // El estado viejo: el carrito seguía lleno después de guardar.
    const viejo = { ...ticketFromSaved(saved()), cart: addToCart([], tinto) };
    const [reconciliado] = mergeServerTickets([viejo], [saved()]);
    // El refresco trae la verdad: una línea guardada, carrito intacto.
    expect(reconciliado.saved).toHaveLength(1);
    expect(reconciliado.savedSubtotalCents).toBe(280_000);
    // Y lo local que todavía no viajó sigue ahí: no se pierde un toque.
    expect(reconciliado.cart).toHaveLength(1);
  });

  it("los importes y las líneas vienen del servidor, no del estado viejo", () => {
    const viejo = {
      ...ticketFromSaved(saved()),
      saved: [], savedSubtotalCents: 0,
    };
    const [x] = mergeServerTickets([viejo], [saved({ subtotalCents: 630_000 })]);
    expect(x.savedSubtotalCents).toBe(630_000);
    expect(x.saved).toHaveLength(1);
  });

  it("el nombre a medio escribir no lo pisa el refresco", () => {
    const viejo = { ...ticketFromSaved(saved()), customerName: "Laurita" };
    const [x] = mergeServerTickets([viejo], [saved()]);
    expect(x.customerName).toBe("Laurita");
    // Pero sí se sabe cuál es el que está en la base, para el PATCH.
    expect(x.savedName).toBe("Laura");
  });

  it("un tiquete cobrado en otra caja sale de la tira", () => {
    const vivo = ticketFromSaved(saved());
    expect(mergeServerTickets([vivo], [])).toHaveLength(1); // el en blanco
    expect(mergeServerTickets([vivo], [])[0].orderId).toBeNull();
  });

  it("…salvo que tenga algo sin enviar: eso no se tira", () => {
    const conCarrito = { ...ticketFromSaved(saved()), cart: addToCart([], pan) };
    const out = mergeServerTickets([conCarrito], []);
    expect(out).toHaveLength(1);
    expect(out[0].cart).toHaveLength(1);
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
