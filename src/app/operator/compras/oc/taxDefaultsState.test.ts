import { describe, expect, it } from "vitest";
import {
  IDLE_TAX_DEFAULTS,
  acceptsResponse,
  canSubmitWithTaxDefaults,
  taxDefaultsFromResponse,
  taxDefaultsPending,
  usableDefaults,
} from "./taxDefaultsState";

describe("la carga fiscal es una máquina de estados, no una bandera", () => {
  it("arranca sin pedir nada y no deja guardar", () => {
    expect(canSubmitWithTaxDefaults(IDLE_TAX_DEFAULTS, "prov")).toBe(false);
    expect(usableDefaults(IDLE_TAX_DEFAULTS, "prov")).toBeUndefined();
  });

  it("mientras está PENDIENTE no se puede guardar", () => {
    const s = taxDefaultsPending("prov");
    expect(canSubmitWithTaxDefaults(s, "prov")).toBe(false);
    expect(usableDefaults(s, "prov")).toBeUndefined();
  });

  it("una respuesta VÁLIDA habilita el guardado y entrega el mapa", () => {
    const s = taxDefaultsFromResponse("prov", true, { defaults: { a: "iva:19" } });
    expect(s).toMatchObject({ status: "ready" });
    expect(usableDefaults(s, "prov")).toEqual({ a: "iva:19" });
    expect(canSubmitWithTaxDefaults(s, "prov")).toBe(true);
  });

  it("una respuesta válida SIN entradas es válida, no un fallo", () => {
    // Ese comercio no tiene impuestos por defecto: es un dato, no un error.
    for (const body of [{ defaults: {} }, {}]) {
      const s = taxDefaultsFromResponse("prov", true, body);
      expect(s.status).toBe("ready");
      expect(canSubmitWithTaxDefaults(s, "prov")).toBe(true);
      expect(usableDefaults(s, "prov")).toEqual({});
    }
  });
});

describe("lo que NO puede pasar por válido", () => {
  it("un 503 es fallida", () => {
    const s = taxDefaultsFromResponse("prov", false, null);
    expect(s.status).toBe("failed");
    expect(canSubmitWithTaxDefaults(s, "prov")).toBe(false);
  });

  it("caso 4: un código de impuesto DESCONOCIDO invalida toda la respuesta", () => {
    // «ilegible» pasaba el esquema y decodeLineTax lo volvía 0 %.
    for (const body of [
      { defaults: { a: "ilegible" } },
      { defaults: { a: "iva:5", b: "ilegible" } },
      { defaults: { a: "iva:999" } },
      { defaults: { a: "IVA:5" } },
      { defaults: { a: "" } },
    ]) {
      const s = taxDefaultsFromResponse("prov", true, body);
      expect(s.status, JSON.stringify(body)).toBe("failed");
      expect(canSubmitWithTaxDefaults(s, "prov")).toBe(false);
    }
  });

  it("los códigos que SÍ emite el servidor se aceptan", () => {
    const body = { defaults: { a: "none", b: "inc", c: "iva:19", d: "iva:5+inc" } };
    expect(taxDefaultsFromResponse("prov", true, body).status).toBe("ready");
  });

  it("bloqueante 1: un 200 con el cuerpo ILEGIBLE es fallida, no mapa vacío", () => {
    for (const body of [null, "no soy json", { defaults: "mal" }, { defaults: { a: 7 } }, []]) {
      const s = taxDefaultsFromResponse("prov", true, body);
      expect(s.status, JSON.stringify(body)).toBe("failed");
      expect(canSubmitWithTaxDefaults(s, "prov")).toBe(false);
    }
  });
});

describe("el estado va atado al proveedor", () => {
  it("bloqueante 2: el mapa de A no sirve para B", () => {
    const s = taxDefaultsFromResponse("A", true, { defaults: { x: "iva:19" } });
    expect(usableDefaults(s, "B")).toBeUndefined();
    expect(canSubmitWithTaxDefaults(s, "B")).toBe(false);
  });

  it("una respuesta que llega tarde, para otro proveedor, se descarta", () => {
    const tardia = taxDefaultsFromResponse("A", true, { defaults: {} });
    expect(acceptsResponse(tardia, "B")).toBe(false);
    expect(acceptsResponse(tardia, "A")).toBe(true);
  });

  it("sin proveedor elegido no se puede guardar ni hay mapa", () => {
    const s = taxDefaultsFromResponse("A", true, { defaults: {} });
    expect(canSubmitWithTaxDefaults(s, null)).toBe(false);
    expect(usableDefaults(s, null)).toBeUndefined();
  });

  it("reintentar vuelve a PENDIENTE y el guardado sigue bloqueado", () => {
    const fallida = taxDefaultsFromResponse("A", false, null);
    expect(canSubmitWithTaxDefaults(fallida, "A")).toBe(false);
    const reintento = taxDefaultsPending("A");
    expect(reintento.status).toBe("pending");
    expect(canSubmitWithTaxDefaults(reintento, "A")).toBe(false);
  });
});
