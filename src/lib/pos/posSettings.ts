// POS DE MOSTRADOR — interruptores por comercio.
//
// El POS es un módulo INDEPENDIENTE del modo de servicio: lo enciende el
// dueño desde /operator/settings/caja (decisión del dueño, 2026-11-29). Un
// comercio `counter` (una cafetería tipo Juan Valdez) lo usa como su
// pantalla principal de venta; uno `table` puede encenderlo para vender en
// barra o para llevar, y esas ventas no ocupan una mesa del salón.
//
// Archivo PURO (sin DB ni React) para que los tests corran sin Prisma, igual
// que `chargeControl.ts`. El guard que lee la bandera de la base vive en las
// páginas y rutas que lo necesitan.

/** Lo que hay que leer de `Restaurant` para resolver los interruptores. */
export type PosSettingsInput = {
  posEnabled: boolean;
  posTipSuggested: boolean;
  /** null = decidir por el modo de servicio. */
  posPrintTicket: boolean | null;
  serviceMode: string;
};

export type PosSettings = {
  /** ¿Está encendida la pantalla de caja para este comercio? */
  enabled: boolean;
  /** ¿Se ofrece propina sugerida al cobrar en el POS? */
  tipSuggested: boolean;
  /** ¿Se imprime el tiquete del cliente en cada cobro del POS? */
  printTicket: boolean;
};

/**
 * Tiquete impreso cuando el dueño no eligió (`posPrintTicket = null`): en
 * mostrador sí —el cliente se lleva su papel y no hay mesero que vuelva—, en
 * un restaurante de mesas no, porque ahí la venta de caja es la excepción.
 */
export function defaultPrintTicket(serviceMode: string): boolean {
  return serviceMode === "counter";
}

/** Resuelve los tres interruptores del POS de un comercio. */
export function resolvePosSettings(input: PosSettingsInput): PosSettings {
  return {
    enabled: input.posEnabled,
    tipSuggested: input.posTipSuggested,
    printTicket: input.posPrintTicket ?? defaultPrintTicket(input.serviceMode),
  };
}

/**
 * ¿Existe ya la PANTALLA del POS?
 *
 * Esta entrega trae los cimientos y el interruptor; la pantalla de caja
 * llega en la siguiente. Mientras esto sea `false`, Configuración → Caja
 * lo dice con todas las letras en vez de ofrecer algo que todavía no
 * está: un interruptor que no hace nada es peor que ninguno.
 *
 * La entrega que trae la pantalla pone esto en `true` y borra los avisos
 * de «próximamente» (una constante, un badge y un aviso).
 */
export const POS_SCREEN_SHIPPED = false;

/**
 * Código que devuelve el servidor cuando alguien intenta ENCENDER el POS
 * antes de que exista la pantalla. Va como código y no como texto: las
 * APIs de MESAPAY no mandan copy en español (ver AGENTS.md).
 */
export const POS_SCREEN_NOT_SHIPPED = "pos_screen_not_shipped" as const;
