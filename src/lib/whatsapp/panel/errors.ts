// Errores del panel de WhatsApp. Sólo códigos: el cliente los traduce y
// nunca viajan textos de mensajes ni datos del chat.
export type PanelErrorCode =
  | "forbidden"
  | "invalid"
  | "not_found"
  | "version_conflict"
  | "chat_unavailable"
  | "opted_out"
  | "identity_conflict"
  | "key_conflict"
  | "not_retryable"
  | "owner_taken"
  | "disconnect_pending"
  | "not_connected"
  | "agent_unavailable"
  | "settings_conflict"
  | "unsupported_media"
  | "media_unavailable"
  | "no_phone"
  | "rate_limited";

const STATUS: Record<PanelErrorCode, number> = {
  forbidden: 403,
  invalid: 400,
  not_found: 404,
  version_conflict: 409,
  chat_unavailable: 409,
  opted_out: 409,
  identity_conflict: 409,
  key_conflict: 409,
  not_retryable: 409,
  owner_taken: 409,
  disconnect_pending: 409,
  not_connected: 409,
  agent_unavailable: 409,
  // Ajustes de seguimiento cambiados en otra pestaña: recargar antes de guardar.
  settings_conflict: 409,
  // Adjunto de un tipo que el panel no sirve (ni se descarga).
  unsupported_media: 415,
  // El adjunto no se puede pedir: sin referencia de descarga o ya descartado.
  media_unavailable: 409,
  // El chat aún no tiene número: el agente no puede atenderlo.
  no_phone: 409,
  rate_limited: 429,
};

export class PanelError extends Error {
  readonly status: number;
  /** Sólo para «invalid»: NOMBRES de los campos que no pasaron la validación. */
  readonly fields?: string[];
  constructor(readonly code: PanelErrorCode, fields?: string[]) {
    super(code);
    this.name = "PanelError";
    this.status = STATUS[code];
    this.fields = fields;
  }
}

// Traduce los errores del almacén a códigos del panel.
export function storeErrorCode(error: unknown): PanelErrorCode | null {
  const message = error instanceof Error ? error.message : "";
  if (message === "WA_CHAT_NOT_FOUND") return "not_found";
  if (message === "WA_CHAT_UNAVAILABLE") return "chat_unavailable";
  if (message === "WA_OUTBOX_KEY_CONFLICT") return "key_conflict";
  if (message === "WA_DISCONNECT_PENDING") return "disconnect_pending";
  // Encender el agente exige una sesión abierta (writeConnection del almacén).
  if (message === "WA_CONNECTION_NOT_OPEN") return "not_connected";
  return null;
}

export function rethrowStoreError(error: unknown): never {
  const code = storeErrorCode(error);
  if (code) throw new PanelError(code);
  throw error;
}
