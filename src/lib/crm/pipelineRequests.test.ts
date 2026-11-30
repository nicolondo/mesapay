import { describe, expect, it } from "vitest";
import { closedListRequests, createListRequests, createRefreshGate, sameListFilters, type ListFilters } from "./pipelineRequests";

const filters = (patch: Partial<ListFilters> = {}): ListFilters =>
  ({ stage: "all", q: "", assignedTo: "", ...patch });

describe("sameListFilters", () => {
  it("compara la tupla entera", () => {
    expect(sameListFilters(filters(), filters())).toBe(true);
    expect(sameListFilters(filters(), filters({ origin: "manual" }))).toBe(false);
    expect(sameListFilters(filters({ q: "ana" }), filters())).toBe(false);
    expect(sameListFilters(filters({ stage: "nuevo" }), filters())).toBe(false);
    expect(sameListFilters(filters({ assignedTo: "u1" }), filters())).toBe(false);
  });

  it("no distingue «sin origen» de undefined", () => {
    expect(sameListFilters(filters({ origin: undefined }), filters())).toBe(true);
  });
});

describe("createListRequests", () => {
  it("sólo la última lanzada sigue vigente", () => {
    const requests = createListRequests();
    const primera = requests.start(filters({ origin: "manual" }));
    expect(primera.isCurrent()).toBe(true);
    const segunda = requests.start(filters({ origin: "import" }));
    expect(primera.isCurrent()).toBe(false);
    expect(segunda.isCurrent()).toBe(true);
  });

  it("aborta la anterior al lanzar otra", () => {
    const requests = createListRequests();
    const primera = requests.start(filters());
    expect(primera.signal.aborted).toBe(false);
    const segunda = requests.start(filters({ q: "ana" }));
    expect(primera.signal.aborted).toBe(true);
    expect(segunda.signal.aborted).toBe(false);
  });

  it("cada lectura conserva la tupla con la que salió", () => {
    const requests = createListRequests();
    const manual = requests.start(filters({ origin: "manual" }));
    requests.start(filters({ origin: "manual", q: "pizza" }));
    // La primera sigue describiendo lo suyo aunque ya no esté vigente.
    expect(manual.filters).toEqual(filters({ origin: "manual" }));
    expect(requests.pending()).toEqual(filters({ origin: "manual", q: "pizza" }));
  });

  it("A → B → A: la respuesta de la primera A no puede aplicarse", () => {
    const requests = createListRequests();
    const primeraA = requests.start(filters({ origin: "manual" }));
    const b = requests.start(filters({ origin: "import" }));
    const segundaA = requests.start(filters({ origin: "manual" }));
    expect(primeraA.isCurrent()).toBe(false);
    expect(b.isCurrent()).toBe(false);
    expect(segundaA.isCurrent()).toBe(true);
  });

  it("al abortar todo, nada de lo que vuele puede aplicarse", () => {
    const requests = createListRequests();
    const enVuelo = requests.start(filters({ origin: "manual" }));
    requests.abort();
    expect(enVuelo.signal.aborted).toBe(true);
    expect(enVuelo.isCurrent()).toBe(false);
    expect(requests.pending()).toBeNull();
  });
});

describe("createListRequests, una vez cerrado", () => {
  it("no deja que nada lanzado después se aplique", () => {
    const requests = createListRequests();
    requests.abort();
    // Un temporizador que nadie limpió, un reintento olvidado: lo que llegue
    // tarde nace abortado y nunca es la vigente.
    const tardía = requests.start(filters({ origin: "manual" }));
    expect(requests.closed()).toBe(true);
    expect(tardía.isCurrent()).toBe(false);
    expect(tardía.signal.aborted).toBe(true);
  });

  it("no se reabre al lanzar otra", () => {
    const requests = createListRequests();
    requests.abort();
    requests.start(filters());
    requests.start(filters({ q: "ana" }));
    expect(requests.closed()).toBe(true);
    expect(requests.pending()).toBeNull();
  });

  it("un control nuevo sí funciona (lo que hace el remontaje)", () => {
    const viejo = createListRequests();
    viejo.abort();
    const nuevo = createListRequests();
    const lectura = nuevo.start(filters({ origin: "manual" }));
    expect(nuevo.closed()).toBe(false);
    expect(lectura.isCurrent()).toBe(true);
    expect(lectura.signal.aborted).toBe(false);
  });
});

describe("createRefreshGate", () => {
  it("deja pasar uno y cierra la ventana hasta que vence", () => {
    const gate = createRefreshGate(60_000);
    expect(gate.take(1_000)).toBe(true);
    expect(gate.take(30_000)).toBe(false);
    expect(gate.take(61_000)).toBe(true);
  });

  it("el primero pasa siempre, por temprano que sea", () => {
    expect(createRefreshGate(60_000).take(0)).toBe(true);
  });

  it("un refresco descartado por otra razón NO consume la ventana", () => {
    const gate = createRefreshGate(60_000);
    // Quien descarta por «hay una lectura en vuelo» ni siquiera pregunta,
    // así que el siguiente intento entra en cuanto se pueda.
    expect(gate.take(1_000)).toBe(true);
    expect(gate.take(61_000)).toBe(true);
    expect(gate.take(61_500)).toBe(false);
  });
});

describe("closedListRequests", () => {
  it("nace cerrado: lo que se lance con él no puede aplicarse", () => {
    const requests = closedListRequests();
    expect(requests.closed()).toBe(true);
    const lectura = requests.start(filters({ origin: "manual" }));
    expect(lectura.isCurrent()).toBe(false);
    expect(lectura.signal.aborted).toBe(true);
  });

  it("consultar no reabre: sólo abrir crea uno nuevo", () => {
    // Lo que hace el componente: el montaje ABRE, los callbacks sólo CONSULTAN.
    let abierto: ReturnType<typeof createListRequests> | null = createListRequests();
    const muerto = closedListRequests();
    const consultar = () => abierto ?? muerto;

    expect(consultar().start(filters()).isCurrent()).toBe(true);
    // Desmontaje: se cierra y se suelta la referencia.
    abierto.abort();
    abierto = null;
    // Un callback tardío consulta y recibe el muerto, no uno nuevo.
    const tardía = consultar().start(filters({ origin: "manual" }));
    expect(tardía.isCurrent()).toBe(false);
    expect(tardía.signal.aborted).toBe(true);
    expect(consultar().closed()).toBe(true);

    // Sólo volver a ABRIR (el remontaje) da un control vivo.
    abierto = createListRequests();
    expect(consultar().start(filters()).isCurrent()).toBe(true);
  });
});
