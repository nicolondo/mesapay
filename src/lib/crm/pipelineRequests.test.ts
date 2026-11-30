import { describe, expect, it } from "vitest";
import { closedListRequests, createListRequests, createRefreshGate, estadoDelListado, modeloInicial, origenAlMontar, ocultarFilas, pintarModelo, reducirLista, sameListFilters, type EventoDelModelo, type ListFilters, type ModeloDeLista } from "./pipelineRequests";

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

describe("ocultarFilas y estadoDelListado", () => {
  const manual: ListFilters = { stage: "all", q: "", assignedTo: "", origin: "manual" };
  const importado: ListFilters = { stage: "all", q: "", assignedTo: "", origin: "import" };
  const apollo: ListFilters = { stage: "all", q: "", assignedTo: "", origin: "apollo" };
  const pintar = (pedido: ListFilters, aplicado: ListFilters | null, ocultas: boolean, enVuelo: boolean) =>
    estadoDelListado({ pedido, aplicado, ocultas, enVuelo });

  it("pinta las filas cuando lo pedido es lo aplicado y no están ocultas", () => {
    expect(pintar(manual, manual, false, false)).toBe("filas");
    // También mientras se refresca su propia tupla.
    expect(pintar(manual, manual, false, true)).toBe("filas");
  });

  it("carga CON las filas de antes en el primer intento de otro origen", () => {
    expect(pintar(importado, manual, false, true)).toBe("cargando");
  });

  it("con las filas ocultas: cargando sin filas, o error con «Reintentar»", () => {
    expect(pintar(importado, manual, true, true)).toBe("cargando-sin-filas");
    expect(pintar(importado, manual, true, false)).toBe("error");
  });

  it("el hueco del debounce no es un error: se siguen viendo las filas de antes", () => {
    // Lo pedido ya cambió (la búsqueda recién tecleada) y su lectura sale en
    // 350 ms: no ha fallado nada, así que no se avisa de nada ni se dice que
    // no hay leads.
    expect(pintar({ ...manual, q: "pepe" }, manual, false, false)).toBe("cargando");
    expect(pintar(importado, manual, false, false)).toBe("cargando");
  });

  it("sin nada aplicado y sin fallos, está cargando", () => {
    expect(pintar(manual, null, false, true)).toBe("cargando");
    expect(pintar(manual, null, false, false)).toBe("cargando");
  });

  it("un fallo del mismo origen que las filas que hay no las esconde", () => {
    expect(ocultarFilas({ ocultas: false, aplicado: manual }, { tipo: "fallo", filtros: manual })).toBe(false);
    // Tampoco una búsqueda dentro de ese origen.
    expect(ocultarFilas({ ocultas: false, aplicado: manual },
      { tipo: "fallo", filtros: { ...manual, q: "pepe" } })).toBe(false);
  });

  it("un fallo de OTRO origen las esconde, y sin nada aplicado también", () => {
    expect(ocultarFilas({ ocultas: false, aplicado: manual }, { tipo: "fallo", filtros: importado })).toBe(true);
    expect(ocultarFilas({ ocultas: false, aplicado: null }, { tipo: "fallo", filtros: manual })).toBe(true);
  });

  it("siguen ocultas con más fallos, de ese origen o de otros", () => {
    let ocultas = ocultarFilas({ ocultas: false, aplicado: manual }, { tipo: "fallo", filtros: importado });
    // Éste es el defecto de la ronda 12: el fallo de un TERCER origen no puede
    // devolver a pantalla las filas de Manual.
    ocultas = ocultarFilas({ ocultas, aplicado: manual }, { tipo: "pedir", pedido: apollo });
    expect(ocultas).toBe(true);
    ocultas = ocultarFilas({ ocultas, aplicado: manual }, { tipo: "fallo", filtros: apollo });
    expect(ocultas).toBe(true);
    ocultas = ocultarFilas({ ocultas, aplicado: manual }, { tipo: "pedir", pedido: importado });
    expect(ocultas).toBe(true);
    expect(pintar(importado, manual, ocultas, true)).toBe("cargando-sin-filas");
  });

  it("las filas vuelven con una respuesta válida o al volver al origen aplicado", () => {
    expect(ocultarFilas({ ocultas: true, aplicado: manual }, { tipo: "aplicada", filtros: importado })).toBe(false);
    expect(ocultarFilas({ ocultas: true, aplicado: manual }, { tipo: "pedir", pedido: manual })).toBe(false);
    // Y una búsqueda DENTRO del origen aplicado también las devuelve: son suyas.
    expect(ocultarFilas({ ocultas: true, aplicado: manual },
      { tipo: "pedir", pedido: { ...manual, q: "pepe" } })).toBe(false);
  });
});

describe("el modelo del listado, todas las secuencias", () => {
  const tupla = (origin?: string, q = ""): ListFilters => ({ stage: "all", q, assignedTo: "", origin });
  // Cuatro orígenes y «Todos» (sin origen), que es el que se perdía al volver.
  const A = tupla("manual"), B = tupla("import"), C = tupla("apollo"), D = tupla("ai_web");
  const T = tupla(undefined);

  /** El alfabeto de eventos, con nombre para poder contar la secuencia. */
  const alfabeto = (estado: ModeloDeLista<ListFilters>): { nombre: string; evento: EventoDelModelo<ListFilters> }[] => [
    { nombre: "pedir A", evento: { tipo: "pedir", pedido: A } },
    { nombre: "pedir B", evento: { tipo: "pedir", pedido: B } },
    { nombre: "pedir C", evento: { tipo: "pedir", pedido: C } },
    { nombre: "pedir D", evento: { tipo: "pedir", pedido: D } },
    { nombre: "pedir Todos", evento: { tipo: "pedir", pedido: T } },
    { nombre: "buscar", evento: { tipo: "pedir", pedido: { ...estado.pedido, q: "pepe" } } },
    { nombre: "leer", evento: { tipo: "leer" } },
    { nombre: "respuesta", evento: { tipo: "respuesta", seq: estado.vigente?.seq ?? -1 } },
    { nombre: "fallo", evento: { tipo: "fallo", seq: estado.vigente?.seq ?? -1 } },
    // Una respuesta de una lectura ya descartada: tiene que no hacer nada.
    { nombre: "respuesta vieja", evento: { tipo: "respuesta", seq: (estado.vigente?.seq ?? 1) - 1 } },
  ];

  /** El invariante, calculado del HISTORIAL de eventos, no del estado: ¿puede
   *  esta secuencia tener filas a la vista? */
  function puedeTenerFilas(
    arranque: ModeloDeLista<ListFilters>,
    secuencia: { nombre: string; evento: EventoDelModelo<ListFilters> }[],
  ): boolean {
    let estado = arranque;
    let fugaPendiente = false;
    for (const paso of secuencia) {
      const aplicadoAntes = estado.aplicado;
      const vigenteAntes = estado.vigente;
      const siguiente = reducirLista(estado, paso.evento);
      if (paso.evento.tipo === "fallo" && vigenteAntes && vigenteAntes.seq === paso.evento.seq) {
        // Falló una lectura de un origen distinto del de las filas aplicadas.
        if (!aplicadoAntes || (vigenteAntes.filtros.origin ?? "") !== (aplicadoAntes.origin ?? "")) {
          fugaPendiente = true;
        }
      }
      if (paso.evento.tipo === "respuesta" && vigenteAntes && vigenteAntes.seq === paso.evento.seq) {
        fugaPendiente = false; // hay filas nuevas
      }
      if (siguiente.aplicado && (siguiente.pedido.origin ?? "") === (siguiente.aplicado.origin ?? "")) {
        fugaPendiente = false; // el origen pedido volvió a ser el aplicado
      }
      estado = siguiente;
    }
    return !fugaPendiente;
  }

  it("en cada paso de cada secuencia hasta profundidad 6 se cumplen los invariantes", () => {
    const PROFUNDIDAD = 6;
    let visitados = 0;
    const roto: string[] = [];
    // Dos arranques: con filas de Manual aplicadas, y recién montado sin nada
    // aplicado (que es donde un fallo no puede confundirse con «no hay leads»).
    // El montaje sin nada aplicado arranca ya leyendo (es lo que hace el
    // componente: pide las filas de la URL antes de pintar nada).
    const montandoTodos: ModeloDeLista<ListFilters> = {
      ...modeloInicial<ListFilters>(T, null), vigente: { seq: 1, filtros: T }, lanzadas: 1,
    };
    const arranques = [modeloInicial<ListFilters>(A, A), montandoTodos];
    let arranque = arranques[0];

    const recorrer = (
      estado: ModeloDeLista<ListFilters>,
      secuencia: { nombre: string; evento: EventoDelModelo<ListFilters> }[],
    ) => {
      if (secuencia.length >= PROFUNDIDAD || roto.length) return;
      for (const paso of alfabeto(estado)) {
        const siguiente = reducirLista(estado, paso.evento);
        const camino = [...secuencia, paso];
        const pintado = pintarModelo(siguiente);
        const enVuelo = siguiente.vigente !== null;
        visitados++;
        // «filas» y «cargando» pintan los dos las filas aplicadas: el
        // invariante va sobre los dos, que es donde estaba la fuga.
        const muestraFilas = pintado === "filas" || pintado === "cargando";
        const problema =
          // El invariante que importa: si se ven filas, son del origen pedido
          // o no ha fallado nada de otro origen desde la última respuesta.
          muestraFilas && !puedeTenerFilas(arranque, camino) ? "filas que no le corresponden"
          // Y «filas» exige respuesta válida de la tupla pedida (de ahí sale
          // «no hay leads en este filtro»).
          : pintado === "filas" && !(siguiente.aplicado && sameListFilters(siguiente.pedido, siguiente.aplicado))
            ? "filas sin respuesta válida de la tupla pedida"
          : pintado === "error" && enVuelo ? "error con una lectura en vuelo"
          // En el modelo cada «pedir» lanza su lectura, así que «cargando»
          // siempre tiene una en vuelo (en el componente existe además el
          // hueco de 350 ms del debounce, que no es parte del modelo).
          : (pintado === "cargando" || pintado === "cargando-sin-filas") && !enVuelo ? "cargando sin lectura en vuelo"
          // Todo estado asentado sin filas ofrece «Reintentar» (es «error»).
          : !enVuelo && pintado !== "filas" && pintado !== "error" ? "asentado sin filas y sin Reintentar"
          : null;
        if (problema) {
          roto.push(`${problema}: ${camino.map(p => p.nombre).join(" → ")} [${pintado}]`);
          return;
        }
        recorrer(siguiente, camino);
      }
    };

    for (const inicial of arranques) {
      arranque = inicial;
      recorrer(inicial, []);
    }
    expect(roto).toEqual([]);
    // Que de verdad recorrió el espacio.
    expect(visitados).toBeGreaterThan(1_000_000);
  });
});

describe("origenAlMontar", () => {
  const sin = { origen: undefined };
  const conManual = { origen: "manual" as const };
  const conImportado = { origen: "import" as const };

  it("con `origin` en la URL manda la URL, visitada o no", () => {
    for (const entradaYaVisitada of [false, true]) {
      expect(origenAlMontar({ origenUrl: "import", entradaYaVisitada, cache: conManual }))
        .toEqual({ origen: "import", escribirEnLaUrl: false, usarCache: false });
      // La caché sólo siembra si habla del mismo origen (guarda de #665).
      expect(origenAlMontar({ origenUrl: "import", entradaYaVisitada, cache: conImportado }))
        .toEqual({ origen: "import", escribirEnLaUrl: false, usarCache: true });
      expect(origenAlMontar({ origenUrl: "import", entradaYaVisitada, cache: null }))
        .toEqual({ origen: "import", escribirEnLaUrl: false, usarCache: false });
    }
  });

  it("sin query en una entrada YA VISITADA es «Todos», aunque la caché tenga otro", () => {
    // Es el defecto de la ronda 13: volver de una ficha a la entrada donde el
    // comercial eligió «Todos» no puede recuperar Manual de la caché.
    expect(origenAlMontar({ origenUrl: undefined, entradaYaVisitada: true, cache: conManual }))
      .toEqual({ origen: undefined, escribirEnLaUrl: false, usarCache: false });
    // Y si la caché es la de «Todos», siembra con ella.
    expect(origenAlMontar({ origenUrl: undefined, entradaYaVisitada: true, cache: sin }))
      .toEqual({ origen: undefined, escribirEnLaUrl: false, usarCache: true });
    expect(origenAlMontar({ origenUrl: undefined, entradaYaVisitada: true, cache: null }))
      .toEqual({ origen: undefined, escribirEnLaUrl: false, usarCache: false });
  });

  it("sin query en una entrada RECIÉN CREADA recupera el filtro de la caché", () => {
    expect(origenAlMontar({ origenUrl: undefined, entradaYaVisitada: false, cache: conManual }))
      .toEqual({ origen: "manual", escribirEnLaUrl: true, usarCache: true });
    // Con la caché en «Todos» no hay nada que escribir.
    expect(origenAlMontar({ origenUrl: undefined, entradaYaVisitada: false, cache: sin }))
      .toEqual({ origen: undefined, escribirEnLaUrl: false, usarCache: true });
    // Y sin caché, tampoco.
    expect(origenAlMontar({ origenUrl: undefined, entradaYaVisitada: false, cache: null }))
      .toEqual({ origen: undefined, escribirEnLaUrl: false, usarCache: false });
  });

  it("la tabla completa: URL × visitada × caché", () => {
    const urls = [undefined, "manual", "import"] as const;
    const caches = [null, sin, conManual, conImportado];
    const filas: string[] = [];
    for (const origenUrl of urls) {
      for (const entradaYaVisitada of [false, true]) {
        for (const cache of caches) {
          const d = origenAlMontar({ origenUrl, entradaYaVisitada, cache });
          filas.push([
            origenUrl ?? "-", entradaYaVisitada ? "visitada" : "nueva",
            cache ? cache.origen ?? "todos" : "sin caché",
            "→", d.origen ?? "todos", d.escribirEnLaUrl ? "escribe" : "no escribe",
            d.usarCache ? "siembra" : "no siembra",
          ].join(" "));
        }
      }
    }
    expect(filas).toEqual([
      "- nueva sin caché → todos no escribe no siembra",
      "- nueva todos → todos no escribe siembra",
      "- nueva manual → manual escribe siembra",
      "- nueva import → import escribe siembra",
      "- visitada sin caché → todos no escribe no siembra",
      "- visitada todos → todos no escribe siembra",
      "- visitada manual → todos no escribe no siembra",
      "- visitada import → todos no escribe no siembra",
      "manual nueva sin caché → manual no escribe no siembra",
      "manual nueva todos → manual no escribe no siembra",
      "manual nueva manual → manual no escribe siembra",
      "manual nueva import → manual no escribe no siembra",
      "manual visitada sin caché → manual no escribe no siembra",
      "manual visitada todos → manual no escribe no siembra",
      "manual visitada manual → manual no escribe siembra",
      "manual visitada import → manual no escribe no siembra",
      "import nueva sin caché → import no escribe no siembra",
      "import nueva todos → import no escribe no siembra",
      "import nueva manual → import no escribe no siembra",
      "import nueva import → import no escribe siembra",
      "import visitada sin caché → import no escribe no siembra",
      "import visitada todos → import no escribe no siembra",
      "import visitada manual → import no escribe no siembra",
      "import visitada import → import no escribe siembra",
    ]);
  });
});
