// La regla que decide si un lote queda confirmado, vuelve al carrito o
// se queda esperando. Lo que más importa: un 401/403 de sesión NO es un
// rechazo del lote — eso fue un cobro doble.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  GONE_CODES,
  REJECT_CODES,
  UNCERTAIN_CODES,
  classifyResponse,
  hasStepIdentity,
  rejectMessageKey,
  retryAfterMs,
  uncertainReason,
  SAFE_ORDER_TOTAL_CENTS,
  type OpStep,
} from "./posResponse";

const json = "application/json; charset=utf-8";
const ok = (step: OpStep, body: Record<string, unknown>) =>
  classifyResponse(step, { status: 200, contentType: json, body });

describe("una confirmación tiene que PARECERLO", () => {
  it("la ronda confirma con su cuenta y su número", () => {
    expect(ok("round", { orderId: "o1", roundSeq: 1 })).toEqual({
      kind: "ok",
      body: { orderId: "o1", roundSeq: 1 },
    });
  });

  it.each([
    ["open", { orderId: "o1", tableId: "t1", shortCode: "AAA111" }],
    ["rename", { ok: true }],
    ["discard", { ok: true }],
    ["total", { orderId: "o1", outstandingCents: 2800 }],
  ] as const)("%s confirma con lo suyo", (step, body) => {
    expect(hasStepIdentity(step, body)).toBe(true);
  });

  /** El 200 HTML de una redirección a la página de acceso. */
  it("un 200 que no es JSON es INCIERTO, no una confirmación", () => {
    expect(
      classifyResponse("round", { status: 200, contentType: "text/html", body: null }),
    ).toMatchObject({ kind: "uncertain" });
  });

  it("un 200 JSON sin la identidad del paso también es incierto", () => {
    expect(ok("round", { ok: true })).toMatchObject({ kind: "uncertain" });
    expect(ok("open", { orderId: "o1" })).toMatchObject({ kind: "uncertain" });
    expect(ok("total", { orderId: "o1" })).toMatchObject({ kind: "uncertain" });
  });

  it("un 200 con la cuenta vacía tampoco", () => {
    expect(hasStepIdentity("open", { orderId: "", tableId: "t1", shortCode: "x" })).toBe(false);
  });
});

describe("un 401/403 describe el REINTENTO, no el lote", () => {
  it.each([401, 403])("%s sin código conocido es incierto", (status) => {
    expect(classifyResponse("round", { status, contentType: "text/html", body: null }))
      .toMatchObject({ kind: "uncertain" });
    expect(classifyResponse("round", { status, contentType: json, body: { error: "unauthorized" } }))
      .toMatchObject({ kind: "uncertain" });
  });

  it("pero un 403 del handler con su código SÍ es rechazo", () => {
    expect(classifyResponse("round", { status: 403, contentType: json, body: { error: "charge_admin_only" } }))
      .toMatchObject({ kind: "rejected", code: "charge_admin_only" });
  });
});

describe("el resto de los desenlaces", () => {
  it.each(["quantity_limit_exceeded", "order_amount_limit_exceeded"])("%s no resuelve un reintento cuyo resultado sigue incierto", (code) => {
    expect(classifyResponse("round", {
      status: 400, contentType: json, body: { error: code, tokenChecked: "attempt" },
    }, { requireTokenMark: true })).toMatchObject({ kind: "uncertain" });
  });
  it("un 4xx con código de la lista cerrada devuelve el lote", () => {
    for (const code of REJECT_CODES) {
      expect(classifyResponse("round", { status: 400, contentType: json, body: { error: code } }))
        .toMatchObject({ kind: "rejected", code });
    }
  });

  it("los códigos de cuenta cerrada tienen su propio desenlace", () => {
    for (const code of GONE_CODES) {
      expect(classifyResponse("round", { status: 409, contentType: json, body: { error: code } }))
        .toMatchObject({ kind: "gone", code });
    }
  });

  it.each([500, 502, 504])("un %s es incierto: pudo escribir", (status) => {
    expect(classifyResponse("round", { status, contentType: json, body: { error: "internal_error" } }))
      .toMatchObject({ kind: "uncertain" });
  });

  it("un 4xx con un código DESCONOCIDO es incierto, no un rechazo", () => {
    expect(classifyResponse("round", { status: 409, contentType: json, body: { error: "operation_conflict" } }))
      .toMatchObject({ kind: "uncertain" });
  });

  it("un 429 es incierto: se reintenta con el mismo token", () => {
    expect(classifyResponse("round", { status: 429, contentType: json, body: { error: "rate_limited" } }))
      .toMatchObject({ kind: "uncertain" });
  });

  it("cada rechazo tiene un mensaje que dice qué hacer", () => {
    expect(rejectMessageKey("invalid items")).toBe("errorItemsRejected");
    expect(rejectMessageKey("round_token_conflict")).toBe("errorSendConflict");
    expect(rejectMessageKey("charge_admin_only")).toBe("errorSession");
    expect(rejectMessageKey("invalid payload")).toBe("errorSend");
  });
});

/**
 * Si una de las rutas de la caja empieza a emitir un código que nadie
 * clasificó, este test lo caza: un código sin clasificar cae en
 * «incierto» y deja al cajero con la caja congelada sin motivo.
 */
describe("ningún código del servidor se queda sin clasificar", () => {
  const CLASIFICADOS = new Set<string>([...REJECT_CODES, ...GONE_CODES]);
  /** A propósito inciertos: pueden haber escrito, así que se reintentan. */
  const INCIERTOS_A_PROPOSITO = new Set<string>(UNCERTAIN_CODES);

  const literales = (file: string) => {
    const src = readFileSync(file, "utf8");
    return [...src.matchAll(/error:\s*"([^"]+)"/g)].map((m) => m[1]);
  };

  it("los de la ruta de tiquetes", () => {
    const codigos = literales("src/app/api/operator/pos/tickets/route.ts");
    expect(codigos.length).toBeGreaterThan(0);
    for (const c of codigos) {
      expect(CLASIFICADOS.has(c) || INCIERTOS_A_PROPOSITO.has(c), `sin clasificar: ${c}`).toBe(true);
    }
  });

  it("los de la ruta compartida de pedidos", () => {
    const codigos = literales("src/app/api/tenant/[slug]/orders/route.ts");
    expect(codigos.length).toBeGreaterThan(0);
    for (const c of codigos) {
      expect(CLASIFICADOS.has(c) || INCIERTOS_A_PROPOSITO.has(c), `sin clasificar: ${c}`).toBe(true);
    }
  });

  // Los dos sitios donde el código no es un literal sino un valor
  // tipado: se fijan a mano para que ampliar la unión rompa acá.
  // Los que NO son literales `error:` sino errores lanzados que
  // `secureApi` convierte en respuesta. Si aparece uno nuevo sin
  // clasificar, la caja se quedaría congelada sin motivo.
  it("los que lanza el motor y traduce secureApi", () => {
    const src = readFileSync("src/lib/secureApi.ts", "utf8");
    const codigos = [...src.matchAll(/error:\s*"([^"]+)"/g)].map((m) => m[1]);
    // Los que llegan por constante, no por literal.
    const porConstante = ["order_invoiced", "payment_in_flight", "operation_conflict", "internal_error"];
    for (const c of [...codigos, ...porConstante]) {
      expect(
        CLASIFICADOS.has(c) || INCIERTOS_A_PROPOSITO.has(c),
        `sin clasificar en secureApi: ${c}`,
      ).toBe(true);
    }
  });

  it("los que viajan como valor: la política y el descarte", () => {
    for (const c of ["no_restaurant", "forbidden", "charge_admin_only", "pos_disabled"]) {
      expect(CLASIFICADOS.has(c), `posAccess: ${c}`).toBe(true);
    }
    for (const c of ["not_found", "not_a_pos_ticket", "ticket_not_empty"]) {
      expect(CLASIFICADOS.has(c), `descarte: ${c}`).toBe(true);
    }
  });
});

/**
 * EL PROTOCOLO. Un rechazo emitido ANTES de consultar el token no dice
 * nada del intento anterior; después, sí. Es lo que distingue «este
 * envío no escribió» de «no sé qué pasó con el que se perdió».
 */
describe("la marca `tokenChecked`", () => {


  describe("PRIMER intento (el lote nunca estuvo incierto)", () => {
    it.each([
      ["un 403 de sesión", 403, { error: "forbidden" }, "rejected"],
      ["la caja apagada", 404, { error: "pos_disabled" }, "rejected"],
      ["un plato agotado marcado attempt", 400, { error: "invalid items", tokenChecked: "attempt" }, "rejected"],
      ["la cuenta cerrada marcada attempt", 409, { error: "order_closed", tokenChecked: "attempt" }, "gone"],
    ] as const)("%s resuelve el lote: no hubo otro envío", (_e, status, body, kind) => {
      expect(classifyResponse("round", { status, contentType: json, body }).kind).toBe(kind);
    });

    it("y un 200 confirma sin necesitar la marca", () => {
      expect(classifyResponse("round", {
        status: 200, contentType: json, body: { orderId: "o1", roundSeq: 1 },
      }).kind).toBe("ok");
    });
  });

  describe("REINTENTO tras un incierto: sólo resuelve lo que vio el token", () => {
    const retry = (status: number, body: Record<string, unknown> | null, ct = json) =>
      classifyResponse("round", { status, contentType: ct, body }, { requireTokenMark: true });

    it.each([
      ["un 403 de sesión con código real", 403, { error: "forbidden" }],
      ["un 403 sin código", 403, { error: "unauthorized" }],
      ["la caja apagada", 404, { error: "pos_disabled" }],
      ["un 404 de comercio", 404, { error: "not_found" }],
      ["un 429", 429, { error: "rate_limited" }],
      ["un 5xx", 500, { error: "internal_error" }],
    ] as const)("%s deja el lote INCIERTO", (_e, status, body) => {
      expect(retry(status, body)).toMatchObject({ kind: "uncertain" });
    });

    it("un 200 sin la marca tampoco confirma", () => {
      expect(retry(200, { orderId: "o1", roundSeq: 1 })).toMatchObject({ kind: "uncertain" });
    });

    it("HTML, menos todavía", () => {
      expect(retry(200, null, "text/html")).toMatchObject({ kind: "uncertain" });
    });

    it.each([
      ["el replay", 200, { orderId: "o1", roundSeq: 1, replayed: true }, "ok"],
      ["el conflicto de token", 409, { error: "round_token_conflict" }, "rejected"],
    ] as const)("con la marca FINAL, %s resuelve", (_e, status, body, kind) => {
      expect(retry(status, { ...body, tokenChecked: "final" }).kind).toBe(kind);
    });

    /**
     * Un rechazo MUTABLE no resuelve en un reintento: depende de un
     * estado que pudo cambiar mientras el primer intento seguía
     * corriendo, y Codex demostró que la ronda igual quedaba guardada.
     */
    it.each([
      ["un plato agotado", 400, { error: "invalid items" }],
      ["la factura emitida", 409, { error: "order_invoiced" }],
      ["la cuenta cerrada", 409, { error: "order_closed" }],
    ] as const)("con la marca ATTEMPT, %s deja el lote incierto", (_e, status, body) => {
      expect(retry(status, { ...body, tokenChecked: "attempt" }).kind).toBe("uncertain");
    });
  });
});

describe("la identidad no se conforma con la forma", () => {
  it("la ronda tiene que ser de LA cuenta que se pidió", () => {
    expect(hasStepIdentity("round", { orderId: "otra", roundSeq: 1 }, { orderId: "o1" }))
      .toBe(false);
    expect(hasStepIdentity("round", { orderId: "o1", roundSeq: 1 }, { orderId: "o1" }))
      .toBe(true);
  });

  it("el número de ronda es un entero positivo", () => {
    for (const roundSeq of [0, -1, 1.5, "1", null]) {
      expect(hasStepIdentity("round", { orderId: "o1", roundSeq }, { orderId: "o1" })).toBe(false);
    }
  });

  it("el importe es un entero en el rango del DOMINIO", () => {
    for (const outstandingCents of [-1, 2.5, "2800", null, SAFE_ORDER_TOTAL_CENTS + 1]) {
      expect(hasStepIdentity("total", { orderId: "o1", outstandingCents }, { orderId: "o1" }))
        .toBe(false);
    }
    // Una cuenta grande pero legítima no puede dejar la caja colgada:
    // el tope es el del servidor, no uno inventado más bajo.
    for (const outstandingCents of [0, 1_200_280_000, SAFE_ORDER_TOTAL_CENTS]) {
      expect(hasStepIdentity("total", { orderId: "o1", outstandingCents }, { orderId: "o1" }))
        .toBe(true);
    }
  });
});

describe("por qué quedó incierto, para decírselo al cajero", () => {
  it.each([
    [401, null, "session"],
    [403, { error: "forbidden" }, "session"],
    [404, { error: "pos_disabled" }, "pos_off"],
    [500, null, "offline"],
    [409, { error: "operation_conflict" }, "unknown"],
  ] as const)("%s → %s", (status, body, esperado) => {
    expect(uncertainReason({ status, contentType: json, body })).toBe(esperado);
  });

  it("sin respuesta es «sin conexión»", () => {
    expect(uncertainReason(null)).toBe("offline");
  });
});

describe("el 429 pide esperar, con tope", () => {
  it.each([
    ["2", 2000],
    ["0", 0],
    ["", 0],
    ["no", 0],
    ["999", 30_000],
  ] as const)("Retry-After %s → %s ms", (header, ms) => {
    expect(retryAfterMs(header)).toBe(ms);
  });
});
