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
