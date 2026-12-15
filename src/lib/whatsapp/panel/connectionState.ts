import type { WaConnectionStatus, WaDesiredState } from "@prisma/client";

// Sin latido en este tiempo, el servicio de WhatsApp se da por detenido.
export const HEARTBEAT_STALE_MS = 60_000;

export type PanelConnectionState =
  | "disconnected"
  | "pairing"
  | "connecting"
  | "open"
  | "logged_out"
  | "error"
  | "service_down";

type Input = {
  status: WaConnectionStatus;
  desiredState: WaDesiredState;
  lastHeartbeatAt: Date | null;
};

/**
 * Estado que ve el dueño. Mientras se pide la conexión, un latido viejo
 * significa que nadie atiende la petición: el servicio está detenido, sin
 * importar el último estado que dejó escrito.
 */
export function deriveConnectionState(input: Input, now: Date): PanelConnectionState {
  const stale = !input.lastHeartbeatAt || now.getTime() - input.lastHeartbeatAt.getTime() > HEARTBEAT_STALE_MS;
  if (input.desiredState === "connected" && stale) return "service_down";
  // Pedida la conexión, lo que quedaba de antes es sólo el camino hacia ella.
  if (input.desiredState === "connected" && (input.status === "disconnected" || input.status === "logged_out")) {
    return "connecting";
  }
  // Sin pedir conexión sólo importan los finales que explican por qué no hay.
  if (input.desiredState === "disconnected") {
    return input.status === "logged_out" || input.status === "error" ? input.status : "disconnected";
  }
  return input.status;
}

/** Cada cuánto conviene volver a preguntar, según el estado. */
export function connectionPollMs(state: PanelConnectionState): number {
  return state === "pairing" || state === "connecting" ? 3_000 : 15_000;
}
