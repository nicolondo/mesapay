// Las dos decisiones de la pantalla Configuración → Caja que NO son
// presentación: cuándo se puede tocar el interruptor y qué se manda al
// servidor. Puras, para poder probarlas (el repo no tiene entorno DOM y
// no vamos a sumar uno por esto).

/**
 * ¿Se puede tocar el interruptor del POS?
 *
 * Mientras la pantalla de caja no exista no se puede ENCENDER... pero sí
 * APAGAR uno que ya esté encendido. Ese caso es real: si hay que echar
 * atrás la entrega que trae el POS, el dueño tiene que poder apagarlo
 * desde su panel sin esperar a nadie. El servidor sigue la misma regla
 * (rechaza `enabled: true`, acepta `enabled: false`).
 */
export function canTogglePos({
  screenShipped,
  enabled,
}: {
  screenShipped: boolean;
  /** El estado ACTUAL del interruptor en la pantalla, no el guardado. */
  enabled: boolean;
}): boolean {
  return screenShipped || enabled;
}

export type PosSettingsPayload = {
  enabled?: boolean;
  tipSuggested: boolean;
  printTicket: boolean | null;
};

/**
 * El cuerpo del PUT. `enabled` va SÓLO si cambió: mandarlo siempre hacía
 * que cambiar la propina de un comercio ya encendido reenviara
 * `enabled: true` y el servidor rechazara el guardado entero con 409.
 */
export function posSettingsPayload({
  enabled,
  initialEnabled,
  tipSuggested,
  printTicket,
}: {
  enabled: boolean;
  initialEnabled: boolean;
  tipSuggested: boolean;
  printTicket: boolean | null;
}): PosSettingsPayload {
  return {
    ...(enabled === initialEnabled ? {} : { enabled }),
    tipSuggested,
    printTicket,
  };
}
