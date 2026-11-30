import { describe, expect, it } from "vitest";
import {
  addToCart,
  canQuickAdd,
  cartItemCount,
  cartLineKey,
  cartSubtotalCents,
  cartToOrderItems,
  clampQty,
  defaultSelections,
  lineAtMaxQty,
  missingRequiredGroups,
  setLineQty,
  unitPriceCents,
  type PosMenuItem,
} from "./posCart";
import { ROUND_ITEM_MAX_QTY } from "@/lib/orders/roundLimits";

const capuchino: PosMenuItem = {
  id: "cap", categoryId: "cafe", name: "Capuchino", priceCents: 7200, available: true,
  modifiers: [
    {
      id: "tam", label: "Tamaño", type: "radio", required: true, default: "Mediano",
      opts: [
        { label: "Pequeño" },
        { label: "Mediano", priceDeltaCents: 700 },
        { label: "Grande", priceDeltaCents: 1400 },
      ],
    },
    {
      id: "extra", label: "Extras", type: "checkbox",
      opts: [{ label: "Shot", priceDeltaCents: 1000 }, { label: "Canela" }],
    },
  ],
};
const tinto: PosMenuItem = {
  id: "tinto", categoryId: "cafe", name: "Tinto", priceCents: 2800, available: true, modifiers: [],
};
const agotado: PosMenuItem = { ...tinto, id: "ago", name: "Affogato", available: false };

describe("unitPriceCents", () => {
  it("suma los deltas de las opciones elegidas", () => {
    expect(unitPriceCents(capuchino, { tam: "Grande" })).toBe(8600);
    expect(unitPriceCents(capuchino, { tam: "Grande", extra: ["Shot"] })).toBe(9600);
  });
  it("sin opciones es el precio de la carta", () => {
    expect(unitPriceCents(tinto, {})).toBe(2800);
  });
  it("una opción que ya no existe en la carta no cobra de más", () => {
    expect(unitPriceCents(capuchino, { tam: "Gigante" })).toBe(7200);
  });
  it("nunca baja de cero", () => {
    const raro: PosMenuItem = { ...tinto, modifiers: [
      { id: "d", label: "Desc", type: "radio", opts: [{ label: "X", priceDeltaCents: -99999 }] },
    ] };
    expect(unitPriceCents(raro, { d: "X" })).toBe(0);
  });
});

describe("cartLineKey — qué es «la misma línea»", () => {
  it("el orden en que se tocaron las opciones no parte la línea", () => {
    expect(cartLineKey("cap", { tam: "Grande", extra: ["Shot", "Canela"] }, null))
      .toBe(cartLineKey("cap", { extra: ["Canela", "Shot"], tam: "Grande" }, null));
  });
  it("una nota distinta sí la parte", () => {
    expect(cartLineKey("cap", {}, "sin azúcar")).not.toBe(cartLineKey("cap", {}, null));
  });
  it("una opción distinta también", () => {
    expect(cartLineKey("cap", { tam: "Grande" }, null)).not.toBe(cartLineKey("cap", { tam: "Mediano" }, null));
  });
});

describe("addToCart", () => {
  it("dos iguales son UNA línea de 2", () => {
    let cart = addToCart([], capuchino, { selections: { tam: "Grande" } });
    cart = addToCart(cart, capuchino, { selections: { tam: "Grande" } });
    expect(cart).toHaveLength(1);
    expect(cart[0].qty).toBe(2);
    expect(cartItemCount(cart)).toBe(2);
  });
  it("distinta opción ⇒ dos líneas", () => {
    let cart = addToCart([], capuchino, { selections: { tam: "Grande" } });
    cart = addToCart(cart, capuchino, { selections: { tam: "Pequeño" } });
    expect(cart).toHaveLength(2);
  });
  it("la nota se recorta y una vacía no parte la línea", () => {
    let cart = addToCart([], tinto, { notes: "   " });
    cart = addToCart(cart, tinto, {});
    expect(cart).toHaveLength(1);
    expect(cart[0].notes).toBeNull();
    expect(addToCart([], tinto, { notes: "  frío " })[0].notes).toBe("frío");
  });
  it("guarda el precio unitario ya resuelto", () => {
    const cart = addToCart([], capuchino, { selections: { tam: "Grande", extra: ["Shot"] } });
    expect(cart[0].unitCents).toBe(9600);
  });
  it("una cantidad explícita se respeta y nunca es menor que 1", () => {
    expect(addToCart([], tinto, { qty: 3 })[0].qty).toBe(3);
    expect(addToCart([], tinto, { qty: 0 })[0].qty).toBe(1);
    expect(addToCart([], tinto, { qty: -5 })[0].qty).toBe(1);
  });
});

describe("setLineQty y el subtotal", () => {
  it("bajar a 0 borra la línea", () => {
    const cart = addToCart([], tinto, { qty: 2 });
    expect(setLineQty(cart, cart[0].key, 0)).toEqual([]);
    expect(setLineQty(cart, cart[0].key, -1)).toEqual([]);
  });
  it("el subtotal multiplica unitario por cantidad", () => {
    let cart = addToCart([], capuchino, { selections: { tam: "Grande" }, qty: 2 }); // 8600×2
    cart = addToCart(cart, tinto, {}); // 2800
    expect(cartSubtotalCents(cart)).toBe(20000);
  });
  it("un carrito vacío suma cero", () => {
    expect(cartSubtotalCents([])).toBe(0);
    expect(cartItemCount([])).toBe(0);
  });
});

describe("modificadores obligatorios", () => {
  it("un grupo obligatorio sin elegir bloquea el toque rápido", () => {
    const sinDefault: PosMenuItem = {
      ...capuchino,
      modifiers: [{ ...capuchino.modifiers[0], default: undefined }],
    };
    expect(missingRequiredGroups(sinDefault, {})).toHaveLength(1);
    expect(canQuickAdd(sinDefault)).toBe(false);
  });
  it("el `default` entra preseleccionado en la hoja", () => {
    expect(defaultSelections(capuchino)).toEqual({ tam: "Mediano" });
    expect(missingRequiredGroups(capuchino, defaultSelections(capuchino))).toHaveLength(0);
  });
  it("un `default` que ya no existe en la carta no se usa", () => {
    const roto: PosMenuItem = {
      ...capuchino,
      modifiers: [{ ...capuchino.modifiers[0], default: "Jumbo" }],
    };
    expect(defaultSelections(roto)).toEqual({});
  });
  it("un grupo obligatorio de casillas vacío también bloquea", () => {
    const item: PosMenuItem = {
      ...tinto,
      modifiers: [{ id: "x", label: "X", type: "checkbox", required: true, opts: [{ label: "A" }] }],
    };
    expect(missingRequiredGroups(item, { x: [] })).toHaveLength(1);
    expect(missingRequiredGroups(item, { x: ["A"] })).toHaveLength(0);
  });
  it("un plato agotado nunca se agrega de un toque", () => {
    expect(canQuickAdd(agotado)).toBe(false);
  });
});

describe("canQuickAdd — con opciones SIEMPRE decide una persona", () => {
  it("sin opciones, un toque y listo", () => {
    expect(canQuickAdd(tinto)).toBe(true);
  });
  it("con opciones se abre la hoja, aunque el obligatorio traiga default", () => {
    // Si no, el cajero nunca podría pedir el grande: no hay forma de
    // abrir la hoja de una línea ya agregada.
    expect(canQuickAdd(capuchino)).toBe(false);
  });
  it("con opciones SÓLO opcionales, también se abre", () => {
    const soloOpcionales: PosMenuItem = {
      ...tinto,
      modifiers: [{ id: "x", label: "Extras", type: "checkbox", opts: [{ label: "Canela" }] }],
    };
    expect(canQuickAdd(soloOpcionales)).toBe(false);
  });
});

describe("cartToOrderItems — el cuerpo que espera la API de siempre", () => {
  it("manda plato, cantidad, opciones y la nota sólo si hay", () => {
    let cart = addToCart([], capuchino, { selections: { tam: "Grande" }, qty: 2 });
    cart = addToCart(cart, tinto, { notes: "frío" });
    expect(cartToOrderItems(cart)).toEqual([
      { menuItemId: "cap", qty: 2, selections: { tam: "Grande" } },
      { menuItemId: "tinto", qty: 1, selections: {}, notes: "frío" },
    ]);
  });
});

describe("el tope de cantidad es el del servidor", () => {
  const cafe: PosMenuItem = {
    id: "m9", categoryId: "c1", name: "Americano",
    priceCents: 450_000, available: true, modifiers: [],
  };

  it("sumar de a toques se frena en el máximo, no lo pasa", () => {
    let cart = addToCart([], cafe);
    for (let i = 0; i < 40; i++) cart = addToCart(cart, cafe);
    expect(cart[0].qty).toBe(ROUND_ITEM_MAX_QTY);
    expect(lineAtMaxQty(cart[0].qty)).toBe(true);
  });

  it("pedir 50 de una vez tampoco: el endpoint rebotaba el tiquete entero", () => {
    expect(addToCart([], cafe, { qty: 50 })[0].qty).toBe(ROUND_ITEM_MAX_QTY);
  });

  it("corregir la cantidad a mano respeta el mismo tope", () => {
    const cart = addToCart([], cafe);
    expect(setLineQty(cart, cart[0].key, 99)[0].qty).toBe(ROUND_ITEM_MAX_QTY);
  });

  it("bajar a cero sigue borrando la línea", () => {
    const cart = addToCart([], cafe);
    expect(setLineQty(cart, cart[0].key, 0)).toEqual([]);
  });

  it("clampQty redondea y acota", () => {
    expect(clampQty(0)).toBe(1);
    expect(clampQty(2.7)).toBe(2);
    expect(clampQty(ROUND_ITEM_MAX_QTY + 1)).toBe(ROUND_ITEM_MAX_QTY);
  });
});

describe("la identidad de una línea no se puede falsificar con separadores", () => {
  const base = { id: "m1", categoryId: "c1", name: "Capuchino", priceCents: 1000, available: true };
  const dosOpciones: PosMenuItem = {
    ...base,
    modifiers: [{ id: "g", label: "Extras", type: "checkbox", opts: [{ label: "A" }, { label: "B" }] }],
  };
  const unaOpcion: PosMenuItem = {
    ...base,
    modifiers: [{ id: "g", label: "Extras", type: "checkbox", opts: [{ label: "A|B", priceDeltaCents: 200 }] }],
  };

  it("«A» y «B» no son lo mismo que una opción llamada «A|B»", () => {
    const dos = cartLineKey("m1", { g: ["A", "B"] }, null);
    const una = cartLineKey("m1", { g: ["A|B"] }, null);
    expect(dos).not.toBe(una);
  });

  it("y por eso no se suman en una sola línea del carrito", () => {
    let cart = addToCart([], dosOpciones, { selections: { g: ["A", "B"] } });
    cart = addToCart(cart, unaOpcion, { selections: { g: ["A|B"] } });
    expect(cart).toHaveLength(2);
    // Cada una con su precio: la segunda lleva el recargo de $2.
    expect(cart.map((l) => l.unitCents).sort()).toEqual([1000, 1200]);
  });

  it("el orden en que se tocaron las opciones sigue sin partir la línea", () => {
    expect(cartLineKey("m1", { g: ["B", "A"] }, null)).toBe(cartLineKey("m1", { g: ["A", "B"] }, null));
  });

  it("una nota con separadores tampoco confunde nada", () => {
    expect(cartLineKey("m1", {}, "a::b")).not.toBe(cartLineKey("m1", { "": "b" }, "a"));
  });
});
