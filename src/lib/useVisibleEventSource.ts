"use client";

import { useEffect, useRef } from "react";

// Una conexión física por URL y pestaña. Las suscripciones sobreviven a
// las conexiones cerradas por el navegador (p. ej., un 502 al renovar).
type Listeners = {
  addEventListener<K extends keyof EventSourceEventMap>(type: K, fn: (ev: EventSourceEventMap[K]) => void): void;
};
type Bind = (source: EventSource) => void;
const streams = new Map<string, ReturnType<typeof createStream>>();
const OPEN_TIMEOUT = 12_000;
const FIRST_RETRY = 1_000;
const MAX_RETRY = 30_000;

function createStream(url: string) {
  const subscribers = new Set<Bind>();
  let source: EventSource | undefined;
  let delay = FIRST_RETRY;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;

  function clearTimers() {
    clearTimeout(watchdog);
    clearTimeout(retry);
    watchdog = retry = undefined;
  }

  function retryLater() {
    if (retry !== undefined) return;
    clearTimeout(watchdog);
    watchdog = undefined;
    retry = setTimeout(connect, delay);
    delay = Math.min(2 * delay, MAX_RETRY);
  }

  // CONNECTING es normal durante la renovación a los 55 s. Darle tiempo
  // al navegador, sin prolongar el plazo con cada error del mismo intento.
  function watchOpening() {
    if (watchdog !== undefined || retry !== undefined) return;
    watchdog = setTimeout(() => {
      source?.close();
      retryLater();
    }, OPEN_TIMEOUT);
  }

  function connect() {
    clearTimers();
    source?.close();
    if (!subscribers.size || document.visibilityState !== "visible") return;

    const next = new EventSource(url);
    source = next;
    next.addEventListener("open", () => {
      if (source !== next) return;
      clearTimers();
      delay = FIRST_RETRY;
    });
    next.addEventListener("error", () => {
      if (source !== next) return;
      if (next.readyState === EventSource.CLOSED) retryLater();
      else watchOpening();
    });
    if (next.readyState !== EventSource.OPEN) watchOpening();
    for (const bind of subscribers) bind(next);
  }

  function online() {
    if (source?.readyState !== EventSource.OPEN) connect();
  }
  window.addEventListener("online", online);

  return {
    add(bind: Bind) {
      subscribers.add(bind);
      if (!source || source.readyState === EventSource.CLOSED) connect();
      else bind(source);
    },
    remove(bind: Bind) {
      subscribers.delete(bind);
      if (subscribers.size) return;
      window.removeEventListener("online", online);
      clearTimers();
      source?.close();
      source = undefined;
      streams.delete(url);
    },
  };
}

export function subscribeToStream(url: string, setup: (es: Listeners) => void, resume: () => void) {
  const shared = streams.get(url) ?? createStream(url);
  streams.set(url, shared);
  let scope: AbortController | undefined;
  const bind = (source: EventSource) => {
    scope?.abort();
    scope = new AbortController();
    const { signal } = scope;
    setup({
      addEventListener(type, fn) {
        source.addEventListener(type, fn, { signal });
      },
    });
    source.addEventListener("open", resume, { signal });
    if (source.readyState === EventSource.OPEN) resume();
  };
  shared.add(bind);
  return () => {
    scope?.abort();
    shared.remove(bind);
  };
}

/**
 * EventSource consciente de la visibilidad de la pestaña.
 *
 * Por qué: mesapay.co corre sobre HTTP/1.1, donde el browser limita a
 * ~6 conexiones por dominio y cada SSE mantiene UNA abierta de forma
 * indefinida. Con varias pestañas abiertas (admin + operator + cocina +
 * preview del diner) las 6 conexiones se agotan y toda navegación nueva
 * queda colgada esperando un socket libre. Cerrando el EventSource
 * cuando la pestaña pasa a segundo plano liberamos el socket; al volver
 * a la pestaña reconectamos y corremos `onResume` para recuperar
 * cualquier cambio ocurrido mientras estábamos desconectados.
 *
 * Uso:
 *   useVisibleEventSource(
 *     `/api/tenant/${slug}/events`,
 *     (es) => es.addEventListener("message", onMsg),
 *     () => router.refresh(),          // opcional: al reconectar
 *   );
 *
 * `setup(es)` se invoca cada vez que se (re)abre la conexión, sobre un
 * canal compartido. Al salir se retiran únicamente los listeners propios.
 *
 * `setup` y `onResume` se leen siempre por ref, así que podés pasar
 * closures nuevas en cada render sin provocar reconexiones — las únicas
 * dependencias de suscripción son `url`, `enabled` y `scope`.
 * `scope` renueva los filtros locales cuando cambia la vista.
 *
 * `opts.enabled` (default true): cuando es false no se abre conexión
 * alguna — útil para gates como "esta estación no imprime acá".
 */
export function useVisibleEventSource(
  url: string,
  setup: (es: Listeners) => void,
  onResume?: () => void,
  opts?: { enabled?: boolean; scope?: string },
) {
  const enabled = opts?.enabled ?? true;
  const scope = opts?.scope;
  const setupRef = useRef(setup);
  const resumeRef = useRef(onResume);

  // Mantener las closures frescas sin reabrir la conexión. Se actualizan
  // en un effect (no durante el render) para no violar las reglas de
  // refs; corre antes que el effect de conexión de abajo, así que cuando
  // éste reabre (cambio de url/enabled) ya lee la última versión.
  useEffect(() => {
    setupRef.current = setup;
    resumeRef.current = onResume;
  });

  useEffect(() => {
    if (!enabled) return;

    let release: (() => void) | undefined;
    function open() {
      release ??= subscribeToStream(url, es => setupRef.current(es), () => resumeRef.current?.());
    }
    function close() {
      release?.();
      release = undefined;
    }
    function onVisibility() {
      if (document.visibilityState === "visible") {
        open();
      } else {
        close();
      }
    }

    if (document.visibilityState === "visible") open();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      close();
    };
  }, [url, enabled, scope]);
}
