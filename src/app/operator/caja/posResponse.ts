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
  // La ruta compartida de pedidos valida esto antes de tocar nada. En la
  // caja no deberían pasar nunca (manda su propio slug y su propia
  // mesa), pero si pasaran, el lote tiene que poder volver al carrito.
  "invalid table",
  "unknown tenant",
  "restaurant_suspended",
] as const;

/**
 * Códigos que dicen «esa cuenta ya no está abierta». El lote vuelve al
 * carrito y el tiquete pierde su identidad.
 *
 * Es seguro porque el handler de la ronda busca el token ANTES de
 * comprobar que la cuenta sigue abierta: un reintento cuyo envío sí se
 * guardó recibe 200 de replay aunque entretanto la cuenta se haya
 * cobrado. Hay test de integración de las dos direcciones.
 */
export const GONE_CODES = ["order_closed", "ticket_closed", "not_found"] as const;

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
export function hasStepIdentity(step: OpStep, body: Record<string, unknown>): boolean {
  const str = (v: unknown) => typeof v === "string" && v.length > 0;
  const int = (v: unknown) => typeof v === "number" && Number.isFinite(v);
  switch (step) {
    case "open":
      return str(body.orderId) && str(body.tableId) && str(body.shortCode);
    case "rename":
    case "discard":
      return body.ok === true;
    case "round":
      return str(body.orderId) && int(body.roundSeq);
    case "total":
      return str(body.orderId) && int(body.outstandingCents);
  }
}

/** La clasificación. Lo que no encaja en nada conocido es INCIERTO. */
export function classifyResponse(step: OpStep, res: ReadResponse): ResponseVerdict {
  const json = (res.contentType ?? "").toLowerCase().includes("application/json");
  if (res.status >= 200 && res.status < 300) {
    if (!json || !res.body || !hasStepIdentity(step, res.body)) return { kind: "uncertain" };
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
  if (code === "charge_admin_only" || code === "forbidden") return "errorSession";
  return "errorSend";
}
