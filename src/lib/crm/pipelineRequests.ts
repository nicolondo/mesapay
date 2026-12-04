/**
 * Las lecturas del listado del CRM, con una sola noción de «la última».
 *
 * El listado se filtra por varias cosas a la vez (origen, búsqueda, etapa,
 * comercial) y cada una podía disparar su propia lectura. Cuando las
 * respuestas llegaban desordenadas, lo que se pintaba y lo que se daba por
 * aplicado podían venir de peticiones distintas: la URL decía «Manual» y en
 * pantalla había una tarjeta importada, porque el origen se confirmaba con
 * filas que habían salido de otra petición.
 *
 * Acá la regla es una: cada lectura se lanza para una tupla COMPLETA de
 * filtros y recibe un número; sólo la última lanzada puede aplicarse, y al
 * aplicarse se escriben juntas las filas y la tupla, las dos de esa misma
 * respuesta. Las anteriores se abortan y, si aun así llegan, se descartan.
 */

export type ListFilters<Stage extends string = string, Origin extends string = string> = {
  stage: Stage | "all";
  q: string;
  assignedTo: string;
  origin?: Origin;
};

/** ¿Describen el mismo listado? (`origin` sin valor y `undefined` son lo mismo.) */
export function sameListFilters(a: ListFilters, b: ListFilters): boolean {
  return a.stage === b.stage && a.q === b.q && a.assignedTo === b.assignedTo
    && (a.origin ?? "") === (b.origin ?? "");
}

export type ListRequest<F extends ListFilters = ListFilters> = {
  /** Número de orden: sólo el mayor emitido sigue vigente. */
  seq: number;
  /** Los filtros con los que salió, fijos desde que salió. */
  filters: F;
  signal: AbortSignal;
  /** ¿Sigue siendo la última lanzada? */
  isCurrent: () => boolean;
};

export type ListRequests<F extends ListFilters = ListFilters> = {
  /** Lanza una lectura: aborta la anterior y devuelve su identidad. */
  start: (filters: F) => ListRequest<F>;
  /** La tupla de la última lectura lanzada, o null si no hay ninguna. */
  pending: () => F | null;
  /** Cierra el control y aborta lo que haya en vuelo (al desmontar). */
  abort: () => void;
  /** Ya cerrado: nada de lo que se lance puede aplicarse. */
  closed: () => boolean;
};

/**
 * Un control YA CERRADO. Es lo que debe devolver la consulta cuando la
 * pantalla no está montada: así una respuesta tardía de un POST, o cualquier
 * callback que llegue tarde, lanza una lectura que nace muerta en vez de
 * resucitar el control y escribir en la pantalla que haya ahora.
 *
 * Abrir y consultar son operaciones distintas a propósito: sólo el montaje
 * abre (`createListRequests`), y la consulta nunca crea.
 */
export function closedListRequests<F extends ListFilters>(): ListRequests<F> {
  const requests = createListRequests<F>();
  requests.abort();
  return requests;
}

export function createListRequests<F extends ListFilters>(): ListRequests<F> {
  let seq = 0;
  let pending: F | null = null;
  let inFlight: AbortController | null = null;
  // Una vez cerrado no se reabre: la pantalla se fue. Lo que se lance después
  // —un temporizador que nadie limpió, un reintento olvidado— nace abortado y
  // nunca es la vigente, así que no puede escribir filas, URL ni caché. Es la
  // red de seguridad para que un descuido futuro no vuelva a tocar una
  // pantalla que ya no existe.
  let closed = false;
  return {
    start(filters) {
      if (closed) {
        const dead = new AbortController();
        dead.abort();
        return { seq: -1, filters, signal: dead.signal, isCurrent: () => false };
      }
      inFlight?.abort();
      const controller = new AbortController();
      inFlight = controller;
      pending = filters;
      const mine = ++seq;
      return {
        seq: mine,
        filters,
        signal: controller.signal,
        isCurrent: () => !closed && mine === seq,
      };
    },
    pending: () => pending,
    abort() {
      inFlight?.abort();
      inFlight = null;
      // Nada de lo que esté volando puede aplicarse ya.
      seq++;
      pending = null;
      closed = true;
    },
    closed: () => closed,
  };
}

/**
 * La ventana del refresco de fondo. Vive acá, como función pura con su
 * intervalo por parámetro, para poder probarla sin esperar un minuto.
 *
 * Reglas: una lectura de fondo como mucho cada `intervalMs`; y si se descarta
 * por otra razón (hay una elección sin confirmar, una lectura de primer plano
 * en vuelo) NO se consume la ventana — si no, la pantalla se quedaría sin
 * refrescar hasta el minuto siguiente.
 */
export function createRefreshGate(intervalMs: number) {
  let last = Number.NEGATIVE_INFINITY;
  return {
    /** ¿Toca refrescar? Sólo consume la ventana cuando responde que sí. */
    take(now: number): boolean {
      if (now - last < intervalMs) return false;
      last = now;
      return true;
    },
  };
}

/** ¿Hablan las dos tuplas del mismo origen? */
function mismoOrigen<F extends ListFilters>(a: F, b: F): boolean {
  return (a.origin ?? "") === (b.origin ?? "");
}

/** Qué tiene que pintar el listado. */
export type EstadoDelListado =
  /** Filas asentadas: hay una respuesta VÁLIDA para la tupla pedida. Con cero
   *  filas, eso —y sólo eso— es «no hay leads en este filtro». */
  | "filas"
  /** Las filas de la tupla pedida están en camino. Mientras llegan se siguen
   *  viendo las de antes, si había (cambiar de búsqueda o de etapa, o el
   *  primer intento de un cambio de origen sin fallos por medio). */
  | "cargando"
  /** En camino y SIN filas: las aplicadas están ocultas. */
  | "cargando-sin-filas"
  /** Asentado y sin filas: se ofrece reintentar. */
  | "error";

/** Lo que le puede pasar al listado. */
export type EventoDeLista<F extends ListFilters> =
  /** Cambia lo PEDIDO: el comercial elige un origen, teclea una búsqueda o
   *  una etapa, o se adopta el origen de la URL. */
  | { tipo: "pedir"; pedido: F }
  /** Se aplica una respuesta válida: pasa a haber filas nuevas. */
  | { tipo: "aplicada"; filtros: F }
  /** Falla la lectura vigente. */
  | { tipo: "fallo"; filtros: F };

/**
 * ¿Están OCULTAS las filas aplicadas? Es la regla general, no un registro de
 * «qué tupla falló» (con dos orígenes fallidos, el último borraba al anterior
 * y las filas del origen aplicado volvían a pantalla debajo del filtro nuevo).
 *
 * Desde que falla una lectura de un origen distinto del aplicado, las filas
 * aplicadas quedan ocultas y SIGUEN ocultas pase lo que pase —más fallos, de
 * ese origen o de otros, reintentos, refocos, búsquedas, etapas, un tercer
 * origen— hasta que:
 *  (a) se aplica una respuesta válida (hay filas nuevas), o
 *  (b) el origen pedido vuelve a ser el aplicado (sus filas son suyas otra
 *      vez, y el comercial las puede tocar sin engaño).
 */
export function ocultarFilas<F extends ListFilters>(
  estado: { ocultas: boolean; aplicado: F | null },
  evento: EventoDeLista<F>,
): boolean {
  switch (evento.tipo) {
    case "aplicada":
      return false;
    case "pedir":
      return estado.aplicado && mismoOrigen(evento.pedido, estado.aplicado) ? false : estado.ocultas;
    case "fallo":
      // Un fallo del MISMO origen que las filas que hay no las esconde: son
      // suyas (un refresco o una búsqueda que no llegó avisa y nada más).
      return estado.ocultas || !estado.aplicado || !mismoOrigen(evento.filtros, estado.aplicado);
  }
}

/**
 * Lo que se pinta se DERIVA del estado asentado; no hay banderas que cada
 * camino encienda y apague.
 *
 * - `aplicado` sólo existe si hay una respuesta válida detrás. Al montar
 *   esperando filas es `null`, y el fallo de esa primera lectura es un error
 *   del listado, no un «no hay leads».
 * - Con las filas ocultas: cargando sin filas si hay lectura en vuelo, error
 *   con «Reintentar» si no.
 * - Si no están ocultas y lo pedido es lo aplicado, son sus filas.
 * - Y si no están ocultas pero lo pedido aún no llegó, se ven las de antes
 *   mientras carga (el primer intento de un cambio de origen, igual que main).
 *   Eso incluye el hueco del debounce de la búsqueda: lo pedido ya cambió y su
 *   lectura sale en 350 ms. Ahí no se puede decir ni que falló —no ha fallado
 *   nada— ni que no hay leads: se siguen viendo las filas de antes. En el
 *   modelo de abajo ese hueco no existe, porque cada «pedir» lanza su lectura.
 */
export function estadoDelListado<F extends ListFilters>(estado: {
  pedido: F;
  aplicado: F | null;
  ocultas: boolean;
  /** ¿Hay una lectura vigente en vuelo? */
  enVuelo: boolean;
}): EstadoDelListado {
  const { pedido, aplicado, ocultas, enVuelo } = estado;
  if (ocultas) return enVuelo ? "cargando-sin-filas" : "error";
  if (aplicado && sameListFilters(pedido, aplicado)) return "filas";
  // Lo pedido no está asentado y no hay nada oculto: se ven las filas de antes
  // mientras llega lo nuevo (o mientras arranca su debounce).
  return "cargando";
}

// ── El modelo completo, para probar el invariante ─────────────────────────
// El componente guarda `pedido`, `aplicado`, `ocultas` y la lectura vigente en
// estado de React y usa `ocultarFilas` y `estadoDelListado`. Este reductor es
// el MISMO modelo, entero y puro, para poder recorrer todas las secuencias de
// eventos en los unitarios.

export type ModeloDeLista<F extends ListFilters> = {
  pedido: F;
  aplicado: F | null;
  ocultas: boolean;
  /** La lectura vigente con la tupla con la que salió, o `null` si no hay. */
  vigente: { seq: number; filtros: F } | null;
  /** Cuántas lecturas se han lanzado (para numerarlas). */
  lanzadas: number;
};

export type EventoDelModelo<F extends ListFilters> =
  /** Cambia lo pedido y sale su lectura. */
  | { tipo: "pedir"; pedido: F }
  /** Sale una lectura de lo pedido sin cambiarlo: «Reintentar» o el refoco. */
  | { tipo: "leer" }
  /** Llega bien la lectura `seq`; si no es la vigente, se descarta. */
  | { tipo: "respuesta"; seq: number }
  /** Falla la lectura `seq`; si no es la vigente, se descarta. */
  | { tipo: "fallo"; seq: number };

export function modeloInicial<F extends ListFilters>(pedido: F, aplicado: F | null): ModeloDeLista<F> {
  return { pedido, aplicado, ocultas: false, vigente: null, lanzadas: 0 };
}

export function reducirLista<F extends ListFilters>(
  estado: ModeloDeLista<F>,
  evento: EventoDelModelo<F>,
): ModeloDeLista<F> {
  switch (evento.tipo) {
    case "pedir": {
      const seq = estado.lanzadas + 1;
      return {
        ...estado,
        pedido: evento.pedido,
        ocultas: ocultarFilas(estado, { tipo: "pedir", pedido: evento.pedido }),
        vigente: { seq, filtros: evento.pedido },
        lanzadas: seq,
      };
    }
    case "leer": {
      const seq = estado.lanzadas + 1;
      return { ...estado, vigente: { seq, filtros: estado.pedido }, lanzadas: seq };
    }
    case "respuesta": {
      const vigente = estado.vigente;
      if (!vigente || vigente.seq !== evento.seq) return estado; // descartada
      return {
        ...estado,
        aplicado: vigente.filtros,
        ocultas: ocultarFilas(estado, { tipo: "aplicada", filtros: vigente.filtros }),
        vigente: null,
      };
    }
    case "fallo": {
      const vigente = estado.vigente;
      if (!vigente || vigente.seq !== evento.seq) return estado; // descartada
      const ocultas = ocultarFilas(estado, { tipo: "fallo", filtros: vigente.filtros });
      // Si falló una lectura del MISMO origen que las filas que hay, lo pedido
      // vuelve a lo aplicado (es lo que hace el componente campo por campo).
      const pedido = !ocultas && estado.aplicado ? estado.aplicado : estado.pedido;
      return { ...estado, pedido, ocultas, vigente: null };
    }
  }
}

/** El estado que se pinta para un modelo. */
export function pintarModelo<F extends ListFilters>(estado: ModeloDeLista<F>): EstadoDelListado {
  return estadoDelListado({
    pedido: estado.pedido,
    aplicado: estado.aplicado,
    ocultas: estado.ocultas,
    enVuelo: estado.vigente !== null,
  });
}


// ── La decisión del montaje ───────────────────────────────────────────────

export type DecisionAlMontar<O extends string> = {
  /** El origen con el que arranca lo PEDIDO. */
  origen: O | undefined;
  /** ¿Hay que escribirlo en la URL? Es la regla (2), y sólo aplica a una
   *  entrada recién creada. */
  escribirEnLaUrl: boolean;
  /** ¿Sirven las filas de la caché para sembrar el primer pintado? */
  usarCache: boolean;
};

/**
 * Qué origen trae el listado al montarse.
 *
 * La URL se escribe en dos sitios y nada más: el gesto del selector y esta
 * regla (2). De ahí sale la clave: una URL SIN `origin` en una entrada **ya
 * visitada** sólo puede significar «Todos» —si al montarla la primera vez
 * había algo que restaurar, la regla (2) ya lo escribió, y cualquier gesto
 * hacia un origen concreto lo escribe—. En una entrada recién creada por una
 * navegación nueva (un enlace del shell, un «Volver al pipeline» que empuja),
 * la ausencia de query es sólo eso: falta de información, y entonces la caché
 * recupera el filtro que el comercial tenía y se le devuelve a la URL.
 *
 * Usar la misma ausencia de query para las dos cosas era lo que perdía «Todos»
 * al volver de una ficha: la caché aún tenía el último origen con filas
 * válidas (Manual) y el montaje lo escribía en la entrada a la que se acababa
 * de volver.
 */
export function origenAlMontar<O extends string>(estado: {
  /** El `origin` de la URL, si trae alguno. */
  origenUrl: O | undefined;
  /** ¿Esta entrada del historial ya se había montado antes? */
  entradaYaVisitada: boolean;
  /** La caché del módulo, si la hay y es coherente. */
  cache: { origen: O | undefined } | null;
}): DecisionAlMontar<O> {
  const { origenUrl, entradaYaVisitada, cache } = estado;
  if (origenUrl !== undefined) {
    // Manda la URL. La caché sólo sirve si habla del mismo origen (#665).
    return { origen: origenUrl, escribirEnLaUrl: false, usarCache: !!cache && cache.origen === origenUrl };
  }
  if (entradaYaVisitada) {
    // Sin query y ya visitada: el comercial eligió «Todos» acá.
    return { origen: undefined, escribirEnLaUrl: false, usarCache: !!cache && cache.origen === undefined };
  }
  if (cache && cache.origen !== undefined) {
    // Entrada nueva: se recupera el filtro que tenía y se le devuelve a la URL.
    return { origen: cache.origen, escribirEnLaUrl: true, usarCache: true };
  }
  return { origen: undefined, escribirEnLaUrl: false, usarCache: !!cache };
}
