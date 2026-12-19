"use client";

import { useEffect, useRef } from "react";

// Cada suscripción tiene sus propios listeners. Una sola conexión física por
// URL y pestaña, incluso durante la transición entre dos vistas del operador.
const streams = new Map<string, { source: EventSource; subscribers: number }>();
type Listeners = {
  addEventListener<K extends keyof EventSourceEventMap>(type: K, fn: (ev: EventSourceEventMap[K]) => void): void;
};

function subscribe(url: string, setup: (es: Listeners) => void, resume: () => void) {
  const shared = streams.get(url) ?? { source: new EventSource(url), subscribers: 0 };
  streams.set(url,shared);
  shared.subscribers++;
  const { source } = shared;
  const scope = new AbortController();
  const listeners: Listeners = {
    addEventListener(type, fn) {
      source.addEventListener(type, fn, { signal: scope.signal });
    },
  };
  setup(listeners);
  listeners.addEventListener("open",resume);
  // Una vista nueva puede sumarse a una conexión ya abierta.
  if (source.readyState === EventSource.OPEN) resume();
  return () => {
    scope.abort();
    if (--shared.subscribers === 0) {
      source.close();
      streams.delete(url);
    }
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

    let release: (()=>void) | undefined;
    function open() {
      release ??= subscribe(url,setupRef.current,()=>resumeRef.current?.());
    }
    function close() {
      release?.();
      release=undefined;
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
