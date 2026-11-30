import { describe, expect, it } from "vitest";
import { closedListRequests, createListRequests, createRefreshGate, estadoDelListado, sameListFilters, type ListFilters } from "./pipelineRequests";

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

describe("estadoDelListado", () => {
  const manual: ListFilters = { stage: "all", q: "", assignedTo: "", origin: "manual" };
  const importado: ListFilters = { stage: "all", q: "", assignedTo: "", origin: "import" };
  const todos: ListFilters = { stage: "all", q: "", assignedTo: "" };

  it("pinta las filas cuando lo pedido es lo aplicado", () => {
    expect(estadoDelListado({ pedido: manual, aplicado: manual, falloDe: null, enVuelo: false })).toBe("filas");
  });

  it("pinta las filas aunque la última lectura de esa misma tupla haya fallado", () => {
    // Un refresco que no llegó avisa y nada más: las filas siguen siendo suyas.
    expect(estadoDelListado({ pedido: manual, aplicado: manual, falloDe: manual, enVuelo: false })).toBe("filas");
  });

  it("pinta las filas mientras se refresca su propia tupla", () => {
    expect(estadoDelListado({ pedido: manual, aplicado: manual, falloDe: null, enVuelo: true })).toBe("filas");
  });

  it("vuelve a las filas en cuanto se re-elige la tupla aplicada tras un error", () => {
    // Importado falló; se vuelve a Manual, que es lo que hay en pantalla.
    expect(estadoDelListado({ pedido: manual, aplicado: manual, falloDe: importado, enVuelo: false })).toBe("filas");
    // Y también si su relectura está en vuelo o vuelve a fallar.
    expect(estadoDelListado({ pedido: manual, aplicado: manual, falloDe: importado, enVuelo: true })).toBe("filas");
    expect(estadoDelListado({ pedido: manual, aplicado: manual, falloDe: manual, enVuelo: true })).toBe("filas");
  });

  it("carga CON las filas de antes en el primer intento de otro origen", () => {
    expect(estadoDelListado({ pedido: importado, aplicado: manual, falloDe: null, enVuelo: true })).toBe("cargando");
    // Un fallo del origen que SÍ está en pantalla no esconde sus filas.
    expect(estadoDelListado({ pedido: importado, aplicado: manual, falloDe: manual, enVuelo: true })).toBe("cargando");
  });

  it("carga SIN filas mientras se recupera de un fallo de ese origen", () => {
    // El reintento (a mano, por refoco o por una búsqueda tecleada desde el
    // error) no puede devolver a pantalla las filas del origen anterior.
    expect(estadoDelListado({ pedido: importado, aplicado: manual, falloDe: importado, enVuelo: true }))
      .toBe("cargando-sin-filas");
    // Da igual que la tupla pedida no sea exactamente la que falló: lo que
    // manda es que lo último asentado para ESE origen fuera un fallo.
    const buscandoEnImportado = { ...importado, q: "pepe" };
    expect(estadoDelListado({ pedido: buscandoEnImportado, aplicado: manual, falloDe: importado, enVuelo: true }))
      .toBe("cargando-sin-filas");
    const etapaEnImportado = { ...importado, stage: "ganado" };
    expect(estadoDelListado({ pedido: etapaEnImportado, aplicado: manual, falloDe: importado, enVuelo: true }))
      .toBe("cargando-sin-filas");
    // Sin nada en vuelo y con otra tupla pedida del mismo origen fallido,
    // tampoco hay filas.
    expect(estadoDelListado({ pedido: buscandoEnImportado, aplicado: manual, falloDe: importado, enVuelo: false }))
      .toBe("cargando-sin-filas");
  });

  it("las filas vuelven al re-elegir el origen aplicado, aunque su fallo siga apuntado", () => {
    expect(estadoDelListado({ pedido: manual, aplicado: manual, falloDe: importado, enVuelo: true })).toBe("filas");
  });

  it("es error cuando la tupla pedida falló y no hay filas que la respalden", () => {
    expect(estadoDelListado({ pedido: importado, aplicado: manual, falloDe: importado, enVuelo: false })).toBe("error");
    expect(estadoDelListado({ pedido: importado, aplicado: null, falloDe: importado, enVuelo: false })).toBe("error");
    // También el caso del montaje esperando filas: sin aplicado, el fallo de
    // la primera lectura es un error del listado, no un «no hay leads».
    expect(estadoDelListado({ pedido: manual, aplicado: null, falloDe: manual, enVuelo: false })).toBe("error");
  });

  it("sin aplicado y sin fallo, está cargando (nunca «filas»)", () => {
    expect(estadoDelListado({ pedido: manual, aplicado: null, falloDe: null, enVuelo: true })).toBe("cargando");
    expect(estadoDelListado({ pedido: manual, aplicado: null, falloDe: null, enVuelo: false })).toBe("cargando");
    // Un fallo de OTRA tupla no deja esta en error.
    expect(estadoDelListado({ pedido: manual, aplicado: null, falloDe: importado, enVuelo: false })).toBe("cargando");
  });

  it("el fallo de otra tupla no esconde nada", () => {
    expect(estadoDelListado({ pedido: importado, aplicado: manual, falloDe: todos, enVuelo: false })).toBe("cargando");
  });

  it("distingue tuplas que sólo difieren en la búsqueda o la etapa", () => {
    const buscando = { ...manual, q: "pepe" };
    expect(estadoDelListado({ pedido: buscando, aplicado: manual, falloDe: buscando, enVuelo: false })).toBe("error");
    expect(estadoDelListado({ pedido: manual, aplicado: manual, falloDe: buscando, enVuelo: false })).toBe("filas");
    const otraEtapa = { ...manual, stage: "ganado" };
    expect(estadoDelListado({ pedido: otraEtapa, aplicado: manual, falloDe: otraEtapa, enVuelo: false })).toBe("error");
  });

  it("la recuperación de una búsqueda dentro del mismo origen fallido no pinta filas", () => {
    const buscando = { ...importado, q: "pepe" };
    for (const enVuelo of [false, true]) {
      expect(estadoDelListado({ pedido: buscando, aplicado: manual, falloDe: importado, enVuelo }))
        .toBe("cargando-sin-filas");
      // Pero dentro del origen APLICADO, una búsqueda sigue cargando con sus
      // filas a la vista (es el caso de siempre).
      expect(estadoDelListado({ pedido: { ...manual, q: "pepe" }, aplicado: manual, falloDe: manual, enVuelo }))
        .toBe("cargando");
    }
  });

  it("la tabla completa: pedido × aplicado × fallo × en vuelo", () => {
    const tuplas = [manual, importado];
    const filas: string[] = [];
    for (const pedido of tuplas) {
      for (const aplicado of [...tuplas, null]) {
        for (const falloDe of [...tuplas, null]) {
          for (const enVuelo of [false, true]) {
            filas.push([
              pedido.origin, aplicado?.origin ?? "-", falloDe?.origin ?? "-", enVuelo ? "vuelo" : "quieto",
              estadoDelListado({ pedido, aplicado, falloDe, enVuelo }),
            ].join(" "));
          }
        }
      }
    }
    expect(filas).toEqual([
      "manual manual manual quieto filas", "manual manual manual vuelo filas",
      "manual manual import quieto filas", "manual manual import vuelo filas",
      "manual manual - quieto filas", "manual manual - vuelo filas",
      "manual import manual quieto error", "manual import manual vuelo cargando-sin-filas",
      "manual import import quieto cargando", "manual import import vuelo cargando",
      "manual import - quieto cargando", "manual import - vuelo cargando",
      "manual - manual quieto error", "manual - manual vuelo cargando-sin-filas",
      "manual - import quieto cargando", "manual - import vuelo cargando",
      "manual - - quieto cargando", "manual - - vuelo cargando",
      "import manual manual quieto cargando", "import manual manual vuelo cargando",
      "import manual import quieto error", "import manual import vuelo cargando-sin-filas",
      "import manual - quieto cargando", "import manual - vuelo cargando",
      "import import manual quieto filas", "import import manual vuelo filas",
      "import import import quieto filas", "import import import vuelo filas",
      "import import - quieto filas", "import import - vuelo filas",
      "import - manual quieto cargando", "import - manual vuelo cargando",
      "import - import quieto error", "import - import vuelo cargando-sin-filas",
      "import - - quieto cargando", "import - - vuelo cargando",
    ]);
  });
});
