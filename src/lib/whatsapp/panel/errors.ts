// Errores del panel de WhatsApp. Sólo códigos: el cliente los traduce y
// nunca viajan textos de mensajes ni datos del chat.
export type PanelErrorCode =
  | "forbidden"
  | "invalid"
  | "not_found"
  | "version_conflict"
  | "chat_unavailable"
  | "opted_out"
  | "key_conflict"
  | "not_retryable"
  | "owner_taken"
  | "agent_unavailable"
  | "rate_limited";

const STATUS: Record<PanelErrorCode, number> = {
  forbidden: 403,
  invalid: 400,
  not_found: 404,
  version_conflict: 409,
  chat_unavailable: 409,
  opted_out: 409,
  key_conflict: 409,
  not_retryable: 409,
  owner_taken: 409,
  agent_unavailable: 409,
  rate_limited: 429,
};

export class PanelError extends Error {
  readonly status: number;
  constructor(readonly code: PanelErrorCode) {
    super(code);
    this.name = "PanelError";
    this.status = STATUS[code];
  }
}

// Traduce los errores del almacén (T1) a códigos del panel.
export function storeErrorCode(error: unknown): PanelErrorCode | null {
  const message = error instanceof Error ? error.message : "";
  if (message === "WA_CHAT_NOT_FOUND") return "not_found";
  if (message === "WA_CHAT_UNAVAILABLE") return "chat_unavailable";
  if (message === "WA_OUTBOX_KEY_CONFLICT") return "key_conflict";
  return null;
}
