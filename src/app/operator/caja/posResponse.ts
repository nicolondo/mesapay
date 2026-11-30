/**
 * CÓMO SE LEE UNA RESPUESTA DEL SERVIDOR EN LA CAJA.
 *
 * Es la regla que decide si un lote queda confirmado, vuelve al carrito
 * o se queda esperando, y por eso vive aparte y se prueba sola.
 *
 * El principio: **un 401 o un 403 describen el REINTENTO, no el lote**.
 * Una sesión que caduca entre el envío perdido y el reintento no dice
 * nada sobre si la ronda llegó a guardarse; devolver el lote a edición
 * ahí fue lo que acabó cobrando dos veces el mismo café. Así que sólo un
 * 4xx del propio handler, con un código de una LISTA CERRADA, saca el
 * lote de «incierto». Todo lo demás —incluido un 200 que no tenga la
 * forma esperada— es incierto.
 */

/** Los pasos de una operación de la caja. */
export type OpStep = "open" | "rename" | "round" | "total" | "discard";

/**
 * Códigos que el handler emite ANTES de escribir, o que prueban por
 * construcción que no escribió. Sólo con uno de éstos el lote vuelve al
 * carrito, editable.
 *
 * Si alguna de las rutas de la caja empieza a emitir un código que no
 * esté acá, el test `posResponse.test.ts` falla: recorre los `error:` de
 * `pos/tickets/route.ts` y de la rama POS de `tenant/[slug]/orders`.
 */
export const REJECT_CODES = [
  "invalid payload",
  "invalid items",
  "invalid",
  "round_token_conflict",
  "pos_ticket_required",
  "pos_disabled",
  "charge_admin_only",
  "no_restaurant",
  "forbidden",
  "not_a_pos_ticket",
  "ticket_not_empty",
  "invalid table",
  "unknown tenant",
  "restaurant_suspended",
  // La cuenta ya tiene factura emitida: no admite más platos. Es
  // definitivo y posterior a la consulta del token, así que el lote
  // vuelve al carrito y se ofrece pasarlo a un tiquete nuevo.
  "order_invoiced",
] as const;

/**
 * Códigos que dicen «esa cuenta ya no está abierta». El lote vuelve al
 * carrito y el tiquete pierde su identidad.
 */
export const GONE_CODES = ["order_closed", "ticket_closed", "not_found"] as const;

/**
 * Códigos que NUNCA resuelven un lote: pudieron escribir, o no dicen
 * nada de lo que pasó. Están enumerados para que el test que recorre
 * las rutas no deje ninguno sin clasificar.
 */
export const UNCERTAIN_CODES = [
  "operation_conflict",
  "internal_error",
  "rate_limited",
  "invalid_origin",
  "unauthorized",
  "cancel_after_served",
  "payment_in_flight",
] as const;

export type ResponseVerdict =
  | { kind: "ok"; body: Record<string, unknown> }
  | { kind: "rejected"; code: string }
  | { kind: "gone"; code: string }
  | { kind: "uncertain" };

/** Lo mínimo de una respuesta que hace falta para clasificarla. */
export type ReadResponse = {
  status: number;
  contentType: string | null;
  /** El cuerpo ya leído, o null si no era JSON o no se pudo leer. */
  body: Record<string, unknown> | null;
};

/**
 * ¿El cuerpo trae la IDENTIDAD que ese paso tiene que devolver? No basta
 * con un 200: una redirección a la página de acceso también responde 200,
 * y con HTML; se tomaba por confirmación y abría el cobro de una cuenta
 * vacía.
 */
export function hasStepIdentity(
  step: OpStep,
  body: Record<string, unknown>,
  expect?: { orderId?: string | null },
): boolean {
  const str = (v: unknown) => typeof v === "string" && v.length > 0;
  const money = (v: unknown) =>
    typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 1_000_000_000;
  const sameOrder = (v: unknown) =>
    str(v) && (!expect?.orderId || v === expect.orderId);
  switch (step) {
    case "open":
      return str(body.orderId) && str(body.tableId) && str(body.shortCode);
    case "rename":
    case "discard":
      return body.ok === true;
    case "round":
      return (
        sameOrder(body.orderId) &&
        typeof body.roundSeq === "number" &&
        Number.isInteger(body.roundSeq) &&
        body.roundSeq > 0
      );
    case "total":
      return sameOrder(body.orderId) && money(body.outstandingCents);
  }
}

export type ClassifyOptions = {
  /** La cuenta sobre la que se pidió el paso, para no aceptar otra. */
  orderId?: string | null;
  /**
   * EL PROTOCOLO. Cuando este paso ya estuvo incierto con este token,
   * sólo resuelve una respuesta emitida DESPUÉS de consultarlo
   * (`tokenChecked`). Un 401, un `pos_disabled` o un 404 de comercio
   * salen ANTES y no dicen nada del intento anterior: tomarlos por
   * rechazo devolvía al carrito un café que ya estaba guardado.
   */
  requireTokenMark?: boolean;
};

/** La clasificación. Lo que no encaja en nada conocido es INCIERTO. */
export function classifyResponse(
  step: OpStep,
  res: ReadResponse,
  opts: ClassifyOptions = {},
): ResponseVerdict {
  const json = (res.contentType ?? "").toLowerCase().includes("application/json");
  // Sin la marca, una respuesta no puede resolver un lote que ya estuvo
  // incierto — da igual qué diga.
  if (opts.requireTokenMark && (!json || !res.body || res.body.tokenChecked !== true)) {
    return { kind: "uncertain" };
  }
  if (res.status >= 200 && res.status < 300) {
    if (!json || !res.body || !hasStepIdentity(step, res.body, opts)) {
      return { kind: "uncertain" };
    }
    return { kind: "ok", body: res.body };
  }
  if (res.status >= 400 && res.status < 500 && json && res.body) {
    const code = typeof res.body.error === "string" ? res.body.error : null;
    if (code && (GONE_CODES as readonly string[]).includes(code)) return { kind: "gone", code };
    if (code && (REJECT_CODES as readonly string[]).includes(code)) return { kind: "rejected", code };
  }
  // 5xx, red, 4xx sin código conocido, 401/403 de sesión, HTML…
  return { kind: "uncertain" };
}

/** El mensaje que le toca a cada rechazo. Claves de `opPos`. */
export function rejectMessageKey(code: string): string {
  if (code === "invalid items") return "errorItemsRejected";
  if (code === "round_token_conflict") return "errorSendConflict";
  if (code === "order_invoiced") return "errorInvoiced";
  if (code === "pos_disabled") return "errorPosOff";
  if (code === "charge_admin_only" || code === "forbidden" || code === "no_restaurant") {
    return "errorSession";
  }
  return "errorSend";
}

/** Por qué quedó incierto, para decírselo al cajero. */
export type UncertainReason = "session" | "pos_off" | "offline" | "unknown";

export function uncertainReason(res: ReadResponse | null): UncertainReason {
  if (!res) return "offline";
  if (res.status === 401 || res.status === 403) return "session";
  if (res.body && res.body.error === "pos_disabled") return "pos_off";
  if (res.status >= 500 || res.status === 0) return "offline";
  return "unknown";
}

/** Segundos que pide esperar un 429, acotados. */
export function retryAfterMs(header: string | null): number {
  const secs = Number((header ?? "").trim());
  if (!Number.isFinite(secs) || secs <= 0) return 0;
  return Math.min(secs, 30) * 1000;
}
