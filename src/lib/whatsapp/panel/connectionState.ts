import type { WaConnectionStatus, WaDesiredState } from "@prisma/client";

// Sin latido en este tiempo, el servicio de WhatsApp se da por detenido.
export const HEARTBEAT_STALE_MS = 60_000;

export type PanelConnectionState =
  | "disconnected"
  | "disconnecting"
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
  disconnectRequestedAt: Date | null;
};

/**
 * Estado que ve el dueño.
 * - Una baja pedida y aún no atendida se muestra como «desvinculando».
 * - Pedida la conexión, un latido viejo significa que nadie la atiende.
 * - `disconnected` sólo aparece tras desvincular (o si nunca se vinculó).
 */
export function deriveConnectionState(input: Input, now: Date): PanelConnectionState {
  if (input.disconnectRequestedAt) return "disconnecting";
  const stale = !input.lastHeartbeatAt || now.getTime() - input.lastHeartbeatAt.getTime() > HEARTBEAT_STALE_MS;
  if (input.desiredState === "connected" && stale) return "service_down";
  if (input.desiredState === "connected" && (input.status === "disconnected" || input.status === "logged_out")) {
    return "connecting";
  }
  if (input.desiredState === "disconnected") {
    return input.status === "logged_out" || input.status === "error" ? input.status : "disconnected";
  }
  return input.status;
}

/** Qué puede hacer el dueño en cada estado; nunca queda sin salida. */
export function connectionActions(state: PanelConnectionState): { link: "link" | "retry" | null; unlink: boolean } {
  switch (state) {
    case "disconnected": return { link: "link", unlink: false };
    case "logged_out": return { link: "link", unlink: false };
    case "error": return { link: "retry", unlink: true };
    case "service_down": return { link: "retry", unlink: true };
    case "pairing": case "connecting": case "open": return { link: null, unlink: true };
    case "disconnecting": return { link: null, unlink: false };
  }
}

/** Cada cuánto conviene volver a preguntar, según el estado. */
export function connectionPollMs(state: PanelConnectionState): number {
  return state === "pairing" || state === "connecting" || state === "disconnecting" ? 3_000 : 15_000;
}
