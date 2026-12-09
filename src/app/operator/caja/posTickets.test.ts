// LA MÁQUINA DE LA CAJA: estado + evento → estado. Una operación a la
// vez, y mientras tanto el tiquete está congelado. Tres rondas de
// revisión encontraron fallos distintos que salían de dejar editar con
// algo en vuelo; acá se fija cada transición.
import { describe, expect, it } from "vitest";
import { addToCart, type PosMenuItem } from "./posCart";
import {
  canRunStep,
  initialPosTickets,
  mergeServerTickets,
  patchPosTicket,
  reconcilePosSelection,
  selectBlankTicket,
  newRoundToken,
  newTicket,
  reduceTicket,
  ticketFromSaved,
  ticketBusy,
  ticketExits,
  ticketFrozen,
  ticketIsEmpty,
  ticketPendingLines,
  ticketTotalCents,
  ticketUnitCount,
  type SavedTicket,
  type Ticket,
  type TicketEvent,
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
  grossSubtotalCents: 280_000,
  taxOnTopCents: 0,
  discountPct: null,
  paidFoodCents: 0,
  frozenTotals: false,
  outstandingCents: 280_000,
  awaitingPaymentCents: 0,
  awaitingTerminal: false,
  roundTokens: [],
  lines: [{
    id: "i1", name: "Tinto campesino", qty: 1, unitCents: 280_000,
    notes: null, modifiers: null, menuItemModifiers: null,
  }],
  ...over,
});

/** Un tiquete con un tinto en el carrito y una operación empezada. */
function enVuelo(then: "stay" | "next" | "charge" = "next", extra: Partial<Ticket> = {}) {
  const t: Ticket = { ...newTicket(), cart: addToCart([], tinto), ...extra };
  return reduceTicket(t, {
    type: "begin", token: "tok", name: "Laura", then, shownTotalCents: 280_000,
  });
}
/** Hasta el paso de la ronda confirmado, que es el caso habitual. */
const conRonda = (then: "stay" | "next" | "charge" = "charge") =>
  reduceTicket(
    reduceTicket(enVuelo(then), {
      type: "stepDone", token: "tok", step: "open",
      orderId: "o1", tableId: "t1", shortCode: "AAA111",
    }),
    { type: "stepDone", token: "tok", step: "round" },
  );

describe("empezar una operación congela el carrito", () => {
  it("lo que había pasa al lote y el carrito queda vacío", () => {
    const t = enVuelo();
    expect(t.op).toMatchObject({ state: "running", token: "tok", then: "next", done: null });
    expect(t.op!.lines.map((l) => l.name)).toEqual(["Tinto campesino"]);
    expect(t.cart).toEqual([]);
    expect(t.op).not.toBeNull();
  });

  it("el total y las unidades siguen contando el lote", () => {
    const t = enVuelo();
    expect(ticketTotalCents(t)).toBe(280_000);
    expect(ticketUnitCount(t)).toBe(1);
    expect(ticketPendingLines(t)).toHaveLength(1);
  });

  it("una segunda operación no empieza: una a la vez", () => {
    const t = enVuelo();
    const otra = reduceTicket(t, {
      type: "begin", token: "otro", name: null, then: "charge", shownTotalCents: 0,
    });
    expect(otra).toBe(t);
  });
});

describe("desenlace 2xx: confirmado", () => {
  it("el lote pasa a guardado y el tiquete se descongela", () => {
    const t = reduceTicket(conRonda("next"), { type: "finished", token: "tok" });
    expect(t.op).toBeNull();
    expect(t.op).toBeNull();
    expect(t.saved).toHaveLength(1);
    expect(t.grossSubtotalCents).toBe(280_000);
    expect(t.orderId).toBe("o1");
    expect(t.savedName).toBe("Laura");
    expect(t.nameDirty).toBe(false);
    expect(ticketTotalCents(t)).toBe(280_000);
  });

  it("una confirmación con OTRO token no toca nada", () => {
    const t = enVuelo();
    expect(reduceTicket(t, {
      type: "stepDone", token: "viejo", step: "open",
      orderId: "o9", tableId: "t9", shortCode: null,
    })).toBe(t);
  });
});

describe("desenlace 4xx definitivo: el lote vuelve entero", () => {
  it("vuelve al carrito, editable y con el motivo a la vista", () => {
    const t = reduceTicket(enVuelo(), { type: "rejected", token: "tok", reason: "Agotado" });
    expect(t.op).toBeNull();
    expect(t.op).toBeNull();
    expect(t.cart.map((l) => l.qty)).toEqual([1]);
    expect(t.rejected).toBe("Agotado");
    expect(t.saved).toEqual([]);
  });

  /** El recorte de 30 a 20 que encontró la revisión: ya no puede pasar. */
  it("no se recorta ninguna unidad: el carrito estaba vacío por invariante", () => {
    const quince = { ...newTicket(), cart: addToCart([], tinto, { qty: 15 }) };
    const vuelo = reduceTicket(quince, {
      type: "begin", token: "tok", name: null, then: "next", shownTotalCents: 0,
    });
    // No se puede marcar nada más mientras hay operación.
    const t = reduceTicket(vuelo, { type: "rejected", token: "tok", reason: "x" });
    expect(t.cart.map((l) => l.qty)).toEqual([15]);
  });

  it("empezar de nuevo borra el motivo anterior", () => {
    const rechazado = reduceTicket(enVuelo(), { type: "rejected", token: "tok", reason: "Agotado" });
    const otra = reduceTicket(rechazado, {
      type: "begin", token: "tok2", name: null, then: "next", shownTotalCents: 0,
    });
    expect(otra.rejected).toBeNull();
  });
});

describe("desenlace incierto: el lote espera", () => {
  it("se queda congelado, con el mismo token y la misma copia", () => {
    const t = reduceTicket(enVuelo(), { type: "uncertain", token: "tok", step: "round", reason: "offline" });
    expect(t.op).toMatchObject({ state: "uncertain", token: "tok" });
    expect(t.op!.lines.map((l) => l.qty)).toEqual([1]);
    expect(t.cart).toEqual([]);
    expect(t.op).not.toBeNull();
  });

  it("«Reintentar» no cambia la copia ni el token, y marca el intento", () => {
    const esperando = reduceTicket(enVuelo(), { type: "uncertain", token: "tok", step: "round", reason: "offline" });
    const t = reduceTicket(esperando, { type: "retry", token: "tok" });
    expect(t.op).toMatchObject({ state: "running", token: "tok", autoRetried: true });
    expect(t.op!.lines).toEqual(esperando.op!.lines);
  });

  it("y si el reintento confirma, se guarda UNA vez", () => {
    const esperando = reduceTicket(enVuelo(), { type: "uncertain", token: "tok", step: "round", reason: "offline" });
    const reintentado = reduceTicket(esperando, { type: "retry", token: "tok" });
    const t = reduceTicket(
      reduceTicket(reintentado, { type: "stepDone", token: "tok", step: "round" }),
      { type: "finished", token: "tok" },
    );
    expect(t.saved).toHaveLength(1);
    expect(t.grossSubtotalCents).toBe(280_000);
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
    expect(t.grossSubtotalCents).toBe(0);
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
    const esperando = reduceTicket(enVuelo(), { type: "uncertain", token: "tok", step: "round", reason: "offline" });
    const t = reduceTicket(esperando, { type: "serverConfirmed", tokens: ["tok"] });
    expect(t.op).toBeNull();
    // No se suma dos veces: lo guardado llega por el merge del servidor.
    expect(t.saved).toEqual([]);
    expect(ticketTotalCents(t)).toBe(0);
  });

  it("si no está en la lista, sigue esperando", () => {
    const esperando = reduceTicket(enVuelo(), { type: "uncertain", token: "tok", step: "round", reason: "offline" });
    expect(reduceTicket(esperando, { type: "serverConfirmed", tokens: ["otro"] })).toBe(esperando);
  });

  it("en el merge, el lote confirmado no duplica el importe", () => {
    const local = {
      ...ticketFromSaved(saved()),
      op: {
        kind: "save" as const, state: "uncertain" as const, token: "tok",
        lines: addToCart([], tinto), name: null, then: "next" as const,
        done: null, shownTotalCents: 0, serverTotalCents: null,
        autoRetried: true, navFailed: false,
        roundEverUncertain: true, uncertainStep: "round" as const,
        uncertainReason: "offline" as const, retryAt: null,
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
        kind: "save" as const, state: "uncertain" as const, token: "tok",
        lines: addToCart([], pan), name: null, then: "next" as const,
        done: null, shownTotalCents: 0, serverTotalCents: null,
        autoRetried: true, navFailed: false,
        roundEverUncertain: true, uncertainStep: "round" as const,
        uncertainReason: "offline" as const, retryAt: null,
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
    expect(out[0].grossSubtotalCents).toBe(280_000);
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
      type: "stepDone", token: "tok", step: "open",
      orderId: "o1", tableId: "t1", shortCode: "AAA111",
    });
    const t = reduceTicket(abierto, { type: "rejected", token: "tok", reason: "Agotado" });
    // El reintento usa ESTA cuenta en vez de abrir otra y dejar residuo.
    expect(t.orderId).toBe("o1");
    expect(t.tableId).toBe("t1");
    expect(t.cart).toHaveLength(1);
  });

  it("un desenlace incierto tampoco", () => {
    const abierto = reduceTicket(enVuelo(), {
      type: "stepDone", token: "tok", step: "open",
      orderId: "o1", tableId: "t1", shortCode: null,
    });
    expect(reduceTicket(abierto, { type: "uncertain", token: "tok", step: "round", reason: "offline" }).orderId).toBe("o1");
  });

  it("el nombre confirmado deja de estar sucio", () => {
    const sucio = { ...enVuelo(), nameDirty: true };
    const t = reduceTicket(sucio, { type: "stepDone", token: "tok", step: "rename" });
    expect(t.savedName).toBe("Laura");
    expect(t.nameDirty).toBe(false);
  });
});

describe("el total vigente antes de cobrar", () => {
  it("si coincide con lo que el cajero vio, se navega", () => {
    const t = reduceTicket(conRonda("charge"), {
      type: "stepDone", token: "tok", step: "total", outstandingCents: 280_000,
    });
    expect(t.op).toMatchObject({ state: "navigating", done: "total" });
  });

  it("si NO coincide, se pide confirmación y no se navega", () => {
    const t = reduceTicket(conRonda("charge"), {
      type: "stepDone", token: "tok", step: "total", outstandingCents: 560_000,
    });
    expect(t.op).toMatchObject({ state: "confirming", serverTotalCents: 560_000 });
    expect(t.op!.shownTotalCents).toBe(280_000);
  });

  it("aceptarlo navega", () => {
    const pidiendo = reduceTicket(conRonda("charge"), {
      type: "stepDone", token: "tok", step: "total", outstandingCents: 560_000,
    });
    expect(reduceTicket(pidiendo, { type: "confirmTotal", token: "tok" }).op)
      .toMatchObject({ state: "navigating" });
  });

  it("cancelarlo suelta la caja sin deshacer la venta", () => {
    const pidiendo = reduceTicket(conRonda("charge"), {
      type: "stepDone", token: "tok", step: "total", outstandingCents: 560_000,
    });
    const t = reduceTicket(pidiendo, { type: "cancelTotal", token: "tok" });
    expect(t.op).toBeNull();
    expect(t.saved).toHaveLength(1);
    expect(t.grossSubtotalCents).toBe(280_000);
  });

  it("la ronda confirmada SALE del lote: no se cuenta dos veces", () => {
    const t = conRonda("charge");
    expect(t.op!.lines).toEqual([]);
    expect(ticketPendingLines(t)).toEqual([]);
    expect(ticketTotalCents(t)).toBe(280_000);
    expect(ticketUnitCount(t)).toBe(1);
  });
});

describe("abrir el cobro no descongela la caja", () => {
  const navegando = reduceTicket(conRonda("charge"), {
    type: "stepDone", token: "tok", step: "total", outstandingCents: 280_000,
  });

  it("mientras navega, el tiquete sigue con operación", () => {
    expect(navegando.op).not.toBeNull();
  });

  it("si la navegación no llega, se avisa y se puede reintentar; NO se suelta", () => {
    const t = reduceTicket(navegando, { type: "navigationFailed", token: "tok" });
    expect(t.op).toMatchObject({ state: "navigating", navFailed: true });
  });

  it("reintentar la navegación limpia el aviso, y sigue siendo navegar", () => {
    // Reintentar el COBRO no es reintentar el envío: no vuelve a correr
    // la secuencia, sólo se empuja otra vez la navegación.
    const fallida = reduceTicket(navegando, { type: "navigationFailed", token: "tok" });
    expect(reduceTicket(fallida, { type: "retryNavigation", token: "tok" }).op)
      .toMatchObject({ state: "navigating", navFailed: false });
  });
});

describe("el reintento arranca en el último paso confirmado", () => {
  it("con la apertura confirmada, el reintento no vuelve a abrir", () => {
    const abierto = reduceTicket(enVuelo(), {
      type: "stepDone", token: "tok", step: "open",
      orderId: "o1", tableId: "t1", shortCode: "AAA111",
    });
    const esperando = reduceTicket(abierto, { type: "uncertain", token: "tok", step: "round", reason: "offline" });
    const t = reduceTicket(esperando, { type: "retry", token: "tok" });
    expect(t.op!.done).toBe("open");
    expect(t.orderId).toBe("o1");
  });

  /** El nombre que no llegó: `done` sigue en `open`, así que se repite. */
  it("un renombrado sin confirmar deja `done` donde estaba", () => {
    const abierto = reduceTicket(
      { ...enVuelo(), nameDirty: true },
      { type: "stepDone", token: "tok", step: "open", orderId: "o1", tableId: "t1", shortCode: null },
    );
    const esperando = reduceTicket(abierto, { type: "uncertain", token: "tok", step: "round", reason: "offline" });
    expect(esperando.op!.done).toBe("open");
  });

  it("con el renombrado confirmado, `done` avanza y el nombre queda puesto", () => {
    const t = reduceTicket(
      { ...enVuelo(), nameDirty: true },
      { type: "stepDone", token: "tok", step: "rename" },
    );
    expect(t.op!.done).toBe("rename");
    expect(t.savedName).toBe("Laura");
    expect(t.nameDirty).toBe(false);
  });
});

describe("descartar es una operación más", () => {
  const descartando = reduceTicket(
    { ...ticketFromSaved(saved()), saved: [] },
    { type: "beginDiscard", token: "del" },
  );

  it("congela el tiquete mientras viaja", () => {
    expect(descartando.op).toMatchObject({ kind: "discard", state: "running" });
  });

  it("no empieza si ya hay otra operación", () => {
    const t = enVuelo();
    expect(reduceTicket(t, { type: "beginDiscard", token: "del" })).toBe(t);
  });

  it("si se pierde la respuesta, se queda esperando como cualquier otra", () => {
    const t = reduceTicket(descartando, { type: "uncertain", token: "del", step: "round", reason: "offline" });
    expect(t.op).toMatchObject({ kind: "discard", state: "uncertain" });
  });
});

describe("de «incierto» no se sale sin el servidor", () => {
  const esperando = reduceTicket(enVuelo(), { type: "uncertain", token: "tok", step: "round", reason: "offline" });

  it.each([
    ["begin", { type: "begin", token: "otro", name: null, then: "next", shownTotalCents: 0 }],
    ["beginDiscard", { type: "beginDiscard", token: "otro" }],
    ["confirmTotal", { type: "confirmTotal", token: "tok" }],
    ["cancelTotal", { type: "cancelTotal", token: "tok" }],
    ["navigationFailed", { type: "navigationFailed", token: "tok" }],
    ["uncertain otra vez", { type: "uncertain", token: "tok", step: "round", reason: "offline" }],
    ["serverConfirmed de otro token", { type: "serverConfirmed", tokens: ["otro"] }],
  ] as const)("%s no lo saca", (_etiqueta, evento) => {
    const t = reduceTicket(esperando, evento as TicketEvent);
    expect(t.op?.state).toBe("uncertain");
    expect(t.op?.token).toBe("tok");
  });

  it("sólo lo sacan el reintento y el token ya guardado", () => {
    expect(reduceTicket(esperando, { type: "retry", token: "tok" }).op?.state).toBe("running");
    expect(reduceTicket(esperando, { type: "serverConfirmed", tokens: ["tok"] }).op).toBeNull();
  });
});

describe("la memoria del lote: una vez incierto, sólo el servidor resuelve", () => {
  it("un incierto EN LA RONDA marca el lote", () => {
    const t = reduceTicket(enVuelo(), {
      type: "uncertain", token: "tok", step: "round", reason: "session",
    });
    expect(t.op).toMatchObject({ roundEverUncertain: true, uncertainReason: "session" });
  });

  // Si lo que se perdió fue la apertura o el renombrado, ninguna ronda
  // pudo quedar a medias: no hace falta exigirle garantías al servidor.
  it.each(["open", "rename"] as const)("un incierto en %s NO lo marca", (step) => {
    const t = reduceTicket(enVuelo(), {
      type: "uncertain", token: "tok", step, reason: "offline",
    });
    expect(t.op?.roundEverUncertain).toBe(false);
    expect(t.op?.uncertainStep).toBe(step);
  });

  it("un incierto DESPUÉS de la ronda confirmada no la marca", () => {
    const t = reduceTicket(conRonda("charge"), {
      type: "uncertain", token: "tok", step: "total", reason: "offline",
    });
    expect(t.op?.roundEverUncertain).toBe(false);
  });

  it("la marca sobrevive al reintento", () => {
    const esperando = reduceTicket(enVuelo(), {
      type: "uncertain", token: "tok", step: "round", reason: "offline",
    });
    expect(reduceTicket(esperando, { type: "retry", token: "tok" }).op?.roundEverUncertain)
      .toBe(true);
  });
});

describe("una cuenta con factura emitida no atrapa el lote", () => {
  const rechazado = reduceTicket(enVuelo(), {
    type: "rejected", token: "tok", reason: "Ya tiene factura", code: "order_invoiced",
  });

  it("el lote vuelve al carrito y se sabe por qué", () => {
    expect(rechazado.cart).toHaveLength(1);
    expect(rechazado.rejectedCode).toBe("order_invoiced");
  });

  it("y se puede llevar a una ficha nueva", () => {
    const t = reduceTicket(
      reduceTicket(enVuelo(), { type: "uncertain", token: "tok", step: "round", reason: "unknown" }),
      { type: "retry", token: "tok" },
    );
    const movido = reduceTicket(t, { type: "moveToNewTicket", token: "tok" });
    expect(movido.op).toBeNull();
    expect(movido.cart).toHaveLength(1);
  });
});

describe("el total proyecta con las reglas de la cuenta", () => {
  const conDescuento = (over: Partial<SavedTicket> = {}) =>
    ticketFromSaved(saved({ grossSubtotalCents: 280_000, discountPct: 10, ...over }));

  /** El fallo: ofrecía $5.320 y el checkout cobraba $5.040. */
  it("el descuento se aplica al subtotal ENTERO, no sólo a lo guardado", () => {
    const t = { ...conDescuento(), cart: addToCart([], tinto) };
    // (280.000 + 280.000) − 10 % = 504.000
    expect(ticketTotalCents(t)).toBe(504_000);
  });

  it("sin descuento, es la suma de siempre", () => {
    const t = { ...ticketFromSaved(saved()), cart: addToCart([], tinto) };
    expect(ticketTotalCents(t)).toBe(560_000);
  });

  it("el impuesto añadido de lo guardado se conserva", () => {
    const t = ticketFromSaved(saved({ grossSubtotalCents: 100_000, taxOnTopCents: 19_000 }));
    expect(ticketTotalCents(t)).toBe(119_000);
  });

  it("lo ya pagado de comida se resta al final", () => {
    const t = ticketFromSaved(saved({ grossSubtotalCents: 560_000, paidFoodCents: 100_000 }));
    expect(ticketTotalCents(t)).toBe(460_000);
  });

  it("nunca baja de cero", () => {
    const t = ticketFromSaved(saved({ grossSubtotalCents: 100_000, paidFoodCents: 500_000 }));
    expect(ticketTotalCents(t)).toBe(0);
  });

  it("una ronda confirmada suma al BRUTO, para que el descuento la alcance", () => {
    const base = { ...conDescuento(), cart: addToCart([], tinto) };
    const vuelo = reduceTicket(base, {
      type: "begin", token: "tok", name: null, then: "next", shownTotalCents: 504_000,
    });
    const t = reduceTicket(vuelo, { type: "stepDone", token: "tok", step: "round" });
    expect(t.grossSubtotalCents).toBe(560_000);
    expect(ticketTotalCents(t)).toBe(504_000);
  });
});

describe("un solo dueño del reintento", () => {
  const PLAZO = 1_764_000_000_000;
  const esperandoConPlazo = reduceTicket(enVuelo(), {
    type: "uncertain", token: "tok", step: "open", reason: "unknown", scheduledUntil: PLAZO,
  });

  it("con un reintento programado, el lote sabe CUÁNDO despierta", () => {
    expect(esperandoConPlazo.op).toMatchObject({ state: "uncertain", retryAt: PLAZO });
  });

  it("al reintentar, el programado deja de estarlo", () => {
    const t = reduceTicket(esperandoConPlazo, { type: "retry", token: "tok" });
    expect(t.op).toMatchObject({ state: "running", retryAt: null });
  });

  /** La invariante: nunca dos peticiones del mismo paso en vuelo. */
  it("un reintento sobre una operación YA en vuelo no hace nada", () => {
    const corriendo = reduceTicket(esperandoConPlazo, { type: "retry", token: "tok" });
    expect(reduceTicket(corriendo, { type: "retry", token: "tok" })).toBe(corriendo);
  });

  it("y un reintento con otro token tampoco", () => {
    expect(reduceTicket(esperandoConPlazo, { type: "retry", token: "otro" }))
      .toBe(esperandoConPlazo);
  });

  describe("el guardián de los pasos diferidos", () => {
    it("deja correr si el lote sigue esperando con ese token", () => {
      expect(canRunStep(esperandoConPlazo, "tok")).toBe(true);
    });

    it("NO si el cajero ya lo tomó (está en vuelo)", () => {
      const corriendo = reduceTicket(esperandoConPlazo, { type: "retry", token: "tok" });
      expect(canRunStep(corriendo, "tok")).toBe(false);
    });

    it("NO si la operación ya terminó", () => {
      expect(canRunStep(newTicket(), "tok")).toBe(false);
    });

    it("NO si es otro token, ni con un tiquete que no existe", () => {
      expect(canRunStep(esperandoConPlazo, "otro")).toBe(false);
      expect(canRunStep(undefined, "tok")).toBe(false);
    });
  });
});

describe("una cuenta congelada no se re-proyecta", () => {
  /** Prefacturada: subtotal 4.000, 10 %, descuento histórico 150. */
  const congelada = ticketFromSaved(
    saved({
      frozenTotals: true,
      outstandingCents: 385_000,
      grossSubtotalCents: 400_000,
      discountPct: 10,
    }),
  );

  it("se usa el pendiente del servidor, no la regla del porcentaje", () => {
    expect(ticketTotalCents(congelada)).toBe(385_000);
  });

  it("y una cuenta viva sí se proyecta", () => {
    const viva = ticketFromSaved(saved({ grossSubtotalCents: 400_000, discountPct: 10 }));
    expect(ticketTotalCents(viva)).toBe(360_000);
  });
});

// ─────────────────────────────────────────────────────────────────────
// LA INVARIANTE: «no hay estado asentado sin salida».
//
// El fallo que la hizo falta: dos 429 seguidos. El primero deja el lote
// esperando con su plazo (sin botón, porque va a saltar el automático);
// el segundo llega cuando el automático YA se gastó, y antes también
// anunciaba una espera — con nadie detrás. La ficha quedaba
// «esperando» para siempre, sin botón y sin recarga, y como la caja
// entera se congela con una operación sin resolver, el cajero se
// quedaba sin forma de seguir cobrando.
// ─────────────────────────────────────────────────────────────────────
describe("ningún estado asentado sin salida", () => {
  const PLAZO = 1_764_000_000_000;

  it("dos 429 seguidos dejan al cajero con Reintentar y Recargar", () => {
    // Primer 429: el reintento automático se programa.
    const primero = reduceTicket(enVuelo(), {
      type: "uncertain", token: "tok", step: "open", reason: "unknown", scheduledUntil: PLAZO,
    });
    expect(primero.op).toMatchObject({ retryAt: PLAZO, autoRetried: false });
    expect(ticketBusy(primero)).toBe(true);
    expect(ticketExits(primero)).toEqual([]);

    // Salta el automático y vuelve a caer en 429. Ya no hay nadie que
    // pueda despertar: el plazo NO se anuncia.
    const reintentando = reduceTicket(primero, { type: "retry", token: "tok" });
    expect(reintentando.op).toMatchObject({ state: "running", autoRetried: true, retryAt: null });
    const segundo = reduceTicket(reintentando, {
      type: "uncertain", token: "tok", step: "open", reason: "unknown", scheduledUntil: PLAZO + 30_000,
    });

    expect(segundo.op).toMatchObject({ state: "uncertain", retryAt: null });
    expect(ticketBusy(segundo)).toBe(false);
    expect(ticketExits(segundo)).toEqual(["retry", "reload"]);
  });

  it("volver a abrir el cobro borra el aviso mientras se intenta", () => {
    const navegando = reduceTicket(conRonda("charge"), {
      type: "stepDone", token: "tok", step: "total", outstandingCents: 280_000,
    });
    expect(navegando.op).toMatchObject({ state: "navigating", navFailed: false });
    expect(ticketBusy(navegando)).toBe(true);
    expect(ticketExits(navegando)).toEqual([]);

    const falló = reduceTicket(navegando, { type: "navigationFailed", token: "tok" });
    expect(ticketBusy(falló)).toBe(false);
    expect(ticketExits(falló)).toEqual(["retryCharge"]);

    const otraVez = reduceTicket(falló, { type: "retryNavigation", token: "tok" });
    expect(otraVez.op).toMatchObject({ state: "navigating", navFailed: false });
    expect(ticketBusy(otraVez)).toBe(true);
  });

  it("el reintento del LOTE sólo arranca desde «esperando»", () => {
    // Desde «confirmando» o «navegando» no es un reintento del envío:
    // cada una tiene su propia salida, y volver a correr la secuencia
    // ahí mandaría una petición que nadie pidió.
    const confirmando = reduceTicket(conRonda("charge"), {
      type: "stepDone", token: "tok", step: "total", outstandingCents: 560_000,
    });
    expect(confirmando.op).toMatchObject({ state: "confirming" });
    expect(reduceTicket(confirmando, { type: "retry", token: "tok" })).toBe(confirmando);

    const navegando = reduceTicket(conRonda("charge"), {
      type: "stepDone", token: "tok", step: "total", outstandingCents: 280_000,
    });
    expect(reduceTicket(navegando, { type: "retry", token: "tok" })).toBe(navegando);
  });

  /**
   * LA RED: se recorren TODOS los estados alcanzables desde los
   * arranques posibles, aplicando todos los eventos, y se exige que
   * cada uno o tenga a alguien trabajando o le ofrezca algo al cajero.
   * Si mañana alguien añade un estado sin salida, esta prueba lo caza
   * sin que haga falta imaginarse el caso.
   */
  it("todos los estados alcanzables tienen a alguien trabajando o una salida", () => {
    const eventos: TicketEvent[] = [
      { type: "begin", token: "tok", name: "Laura", then: "charge", shownTotalCents: 280_000 },
      { type: "begin", token: "tok", name: "Laura", then: "next", shownTotalCents: 280_000 },
      { type: "beginDiscard", token: "tok" },
      { type: "stepDone", token: "tok", step: "open", orderId: "o1", tableId: "t1", shortCode: "AAA111" },
      { type: "stepDone", token: "tok", step: "rename" },
      { type: "stepDone", token: "tok", step: "round" },
      { type: "stepDone", token: "tok", step: "total", outstandingCents: 280_000 },
      { type: "stepDone", token: "tok", step: "total", outstandingCents: 999_000 },
      { type: "finished", token: "tok" },
      { type: "confirmTotal", token: "tok" },
      { type: "cancelTotal", token: "tok" },
      { type: "navigationFailed", token: "tok" },
      { type: "retryNavigation", token: "tok" },
      { type: "rejected", token: "tok", reason: "no", code: "order_invoiced" },
      { type: "uncertain", token: "tok", step: "round", reason: "offline" },
      { type: "uncertain", token: "tok", step: "round", reason: "offline", scheduledUntil: PLAZO },
      { type: "uncertain", token: "tok", step: "open", reason: "unknown", scheduledUntil: PLAZO },
      { type: "moveToNewTicket", token: "tok" },
      { type: "retry", token: "tok" },
      { type: "gone", token: "tok", reason: "se fue" },
      { type: "serverConfirmed", tokens: ["tok"] },
    ];
    // La identidad de la ficha no cambia la invariante; lo que cambia
    // es la operación. Se normaliza para que el recorrido converja.
    const huella = (t: Ticket) =>
      JSON.stringify([
        t.op && {
          kind: t.op.kind, state: t.op.state, done: t.op.done,
          autoRetried: t.op.autoRetried, navFailed: t.op.navFailed,
          retryAt: t.op.retryAt, roundEverUncertain: t.op.roundEverUncertain,
          lines: t.op.lines.length, then: t.op.then,
          serverTotalCents: t.op.serverTotalCents,
        },
        t.cart.length, t.saved.length, t.rejectedCode, t.orderId !== null,
      ]);

    const inicio: Ticket[] = [
      { ...newTicket(), cart: addToCart([], tinto) },
      ticketFromSaved(saved()),
      { ...ticketFromSaved(saved()), cart: addToCart([], pan) },
    ];
    const vistos = new Map<string, Ticket>();
    const cola = [...inicio];
    while (cola.length > 0) {
      const t = cola.pop() as Ticket;
      const h = huella(t);
      if (vistos.has(h)) continue;
      vistos.set(h, t);
      for (const e of eventos) cola.push(reduceTicket(t, e));
    }

    expect(vistos.size).toBeGreaterThan(20);
    const sinSalida = [...vistos.values()].filter(
      (t) => !ticketBusy(t) && ticketExits(t).length === 0,
    );
    expect(sinSalida.map((t) => t.op)).toEqual([]);

    // Y de paso: la marca de espera no puede sobrevivir al automático.
    const dosDueños = [...vistos.values()].filter(
      (t) => t.op !== null && t.op.retryAt !== null && t.op.autoRetried,
    );
    expect(dosDueños.map((t) => t.op)).toEqual([]);
  });
});

/**
 * UN COBRO EN CURSO congela la ficha. No es una regla nueva de la
 * pantalla: la cuenta está en `paying`, así que el servidor ya rebota
 * una línea nueva (`order_closed`) y el descarte (`ticket_not_empty`).
 * La caja lo dice antes del rebote.
 */
describe("un cobro en curso congela la ficha", () => {
  it("con una solicitud pendiente, el tiquete no se toca", () => {
    const conSolicitud = ticketFromSaved(
      saved({ awaitingPaymentCents: 280_000, awaitingTerminal: true }),
    );
    expect(ticketFrozen(conSolicitud)).toBe(true);
    // Y sin operación: cobrar sigue siendo posible, que es adónde hay
    // que ir para cancelarla o retomarla.
    expect(conSolicitud.op).toBeNull();
    expect(ticketExits(conSolicitud)).toEqual(["edit"]);
  });

  it("sin solicitud, se toca como siempre", () => {
    expect(ticketFrozen(ticketFromSaved(saved()))).toBe(false);
  });

  it("si la cuenta se fue, no queda ninguna solicitud que esperar", () => {
    const conSolicitud = ticketFromSaved(
      saved({ awaitingPaymentCents: 280_000, awaitingTerminal: true }),
    );
    const vuelo = reduceTicket({ ...conSolicitud, cart: addToCart([], tinto) }, {
      type: "begin", token: "tok", name: null, then: "charge", shownTotalCents: 280_000,
    });
    const ida = reduceTicket(vuelo, { type: "gone", token: "tok", reason: "se fue" });
    expect(ida.awaitingPaymentCents).toBe(0);
    expect(ida.awaitingTerminal).toBe(false);
    expect(ticketFrozen(ida)).toBe(false);
  });
});

describe("la ficha activa al volver del cobro", () => {
  const alicia = saved({ id: "a", customerName: "Alicia", paidFoodCents: 100_000 });
  const bernardo = saved({ id: "b", customerName: "Bernardo" });

  it("tras el saldo, Alicia ya no está y la siguiente ronda se arma en blanco", () => {
    const [active, other] = initialPosTickets([bernardo], alicia.id);
    expect(active.orderId).toBeNull();
    expect(ticketIsEmpty(active)).toBe(true);
    expect(other.customerName).toBe("Bernardo");
  });

  it("tras el abono, retoma a Alicia aunque Bernardo sea el primero", () => {
    const [active, other] = initialPosTickets([bernardo, alicia], alicia.id);
    expect(active.customerName).toBe("Alicia");
    expect(ticketTotalCents(active)).toBe(180_000);
    expect(other.customerName).toBe("Bernardo");
  });
});

describe("selección de fichas", () => {
  it("Nuevo reutiliza la misma ficha y conserva las que tienen nombre, líneas, cuenta u operación", () => {
    const others = [
      { ...newTicket(), customerName: "Alicia" },
      { ...newTicket(), cart: addToCart([], tinto) },
      ticketFromSaved(saved({ customerName: null, lines: [] })),
      enVuelo(),
    ];
    const first = selectBlankTicket(others);
    expect(first.tickets).toHaveLength(others.length + 1);
    expect(selectBlankTicket(first.tickets)).toEqual(first);
    expect(first.tickets.slice(0, -1)).toEqual(others);
  });

  it("al vaciar una ficha conserva su clave y retira la vacía aparcada", () => {
    const active = { ...newTicket(), cart: addToCart([], tinto) };
    const named = { ...newTicket(), customerName: "Alicia" };
    const tickets = patchPosTicket([newTicket(), active, named], active.key, t => ({ ...t, cart: [] }));
    expect(tickets.map(t => t.key)).toEqual([active.key, named.key]);
    expect(selectBlankTicket(tickets).activeKey).toBe(active.key);
  });

  it("restaura la cuenta del historial sobre el refresco que llega a la vez", () => {
    const bernardo = saved({ id: "b", customerName: "Bernardo" });
    const alicia = saved({ id: "a", customerName: "Alicia" });
    const initial = reconcilePosSelection(null, [bernardo], null);
    const update = reconcilePosSelection(initial, [bernardo, alicia], alicia.id);
    expect(update.activeKey).toBe(alicia.id);
    expect(update.tickets.map(t => t.orderId)).toEqual([alicia.id, bernardo.id]);
  });
});
