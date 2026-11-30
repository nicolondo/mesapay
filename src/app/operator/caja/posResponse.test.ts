// La regla que decide si un lote queda confirmado, vuelve al carrito o
// se queda esperando. Lo que más importa: un 401/403 de sesión NO es un
// rechazo del lote — eso fue un cobro doble.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  GONE_CODES,
  REJECT_CODES,
  classifyResponse,
  hasStepIdentity,
  rejectMessageKey,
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
    ).toEqual({ kind: "uncertain" });
  });

  it("un 200 JSON sin la identidad del paso también es incierto", () => {
    expect(ok("round", { ok: true })).toEqual({ kind: "uncertain" });
    expect(ok("open", { orderId: "o1" })).toEqual({ kind: "uncertain" });
    expect(ok("total", { orderId: "o1" })).toEqual({ kind: "uncertain" });
  });

  it("un 200 con la cuenta vacía tampoco", () => {
    expect(hasStepIdentity("open", { orderId: "", tableId: "t1", shortCode: "x" })).toBe(false);
  });
});

describe("un 401/403 describe el REINTENTO, no el lote", () => {
  it.each([401, 403])("%s sin código conocido es incierto", (status) => {
    expect(classifyResponse("round", { status, contentType: "text/html", body: null }))
      .toEqual({ kind: "uncertain" });
    expect(classifyResponse("round", { status, contentType: json, body: { error: "unauthorized" } }))
      .toEqual({ kind: "uncertain" });
  });

  it("pero un 403 del handler con su código SÍ es rechazo", () => {
    expect(classifyResponse("round", { status: 403, contentType: json, body: { error: "charge_admin_only" } }))
      .toEqual({ kind: "rejected", code: "charge_admin_only" });
  });
});

describe("el resto de los desenlaces", () => {
  it("un 4xx con código de la lista cerrada devuelve el lote", () => {
    for (const code of REJECT_CODES) {
      expect(classifyResponse("round", { status: 400, contentType: json, body: { error: code } }))
        .toEqual({ kind: "rejected", code });
    }
  });

  it("los códigos de cuenta cerrada tienen su propio desenlace", () => {
    for (const code of GONE_CODES) {
      expect(classifyResponse("round", { status: 409, contentType: json, body: { error: code } }))
        .toEqual({ kind: "gone", code });
    }
  });

  it.each([500, 502, 504])("un %s es incierto: pudo escribir", (status) => {
    expect(classifyResponse("round", { status, contentType: json, body: { error: "internal_error" } }))
      .toEqual({ kind: "uncertain" });
  });

  it("un 4xx con un código DESCONOCIDO es incierto, no un rechazo", () => {
    expect(classifyResponse("round", { status: 409, contentType: json, body: { error: "operation_conflict" } }))
      .toEqual({ kind: "uncertain" });
  });

  it("un 429 es incierto: se reintenta con el mismo token", () => {
    expect(classifyResponse("round", { status: 429, contentType: json, body: { error: "rate_limited" } }))
      .toEqual({ kind: "uncertain" });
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
  const INCIERTOS_A_PROPOSITO = new Set(["operation_conflict", "internal_error", "rate_limited"]);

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
  it("los que viajan como valor: la política y el descarte", () => {
    for (const c of ["no_restaurant", "forbidden", "charge_admin_only", "pos_disabled"]) {
      expect(CLASIFICADOS.has(c), `posAccess: ${c}`).toBe(true);
    }
    for (const c of ["not_found", "not_a_pos_ticket", "ticket_not_empty"]) {
      expect(CLASIFICADOS.has(c), `descarte: ${c}`).toBe(true);
    }
  });
});
