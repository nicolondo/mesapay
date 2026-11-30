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
  /** Aborta lo que haya en vuelo (al desmontar, por ejemplo). */
  abort: () => void;
};

export function createListRequests<F extends ListFilters>(): ListRequests<F> {
  let seq = 0;
  let pending: F | null = null;
  let inFlight: AbortController | null = null;
  return {
    start(filters) {
      inFlight?.abort();
      const controller = new AbortController();
      inFlight = controller;
      pending = filters;
      const mine = ++seq;
      return {
        seq: mine,
        filters,
        signal: controller.signal,
        isCurrent: () => mine === seq,
      };
    },
    pending: () => pending,
    abort() {
      inFlight?.abort();
      inFlight = null;
      // Nada de lo que esté volando puede aplicarse ya.
      seq++;
      pending = null;
    },
  };
}
