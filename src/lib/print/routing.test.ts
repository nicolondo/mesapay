import { describe, expect, it } from "vitest";
import {
  invoiceDedupeKey,
  invoicePrintDecision,
  invoicePrinterWhere,
} from "./routing";

/**
 * Las reglas puras de la impresión de la factura: cuándo sale papel y
 * por dónde. Son las que hacen que un comercio con facturación
 * electrónica NO saque la tirilla al cobrar (sale la factura electrónica
 * al aceptarla la DIAN) y que la impresora elegida en Configuración sea
 * la única que la recibe.
 */
describe("invoicePrintDecision — ¿sale papel?", () => {
  it("sin facturación electrónica, el cobro imprime el comprobante", () => {
    expect(
      invoicePrintDecision({ trigger: "paid", autoPrint: true, einvoicing: false }),
    ).toBe("print");
  });

  it("con facturación electrónica, el cobro NO imprime: espera a la DIAN", () => {
    expect(
      invoicePrintDecision({ trigger: "paid", autoPrint: true, einvoicing: true }),
    ).toBe("skip_waits_dian");
  });

  it("la aceptación de la DIAN imprime la factura electrónica", () => {
    expect(
      invoicePrintDecision({
        trigger: "dian_accepted",
        autoPrint: true,
        einvoicing: true,
      }),
    ).toBe("print");
  });

  it("con el automático apagado no imprime ni el cobro ni la aceptación", () => {
    expect(
      invoicePrintDecision({ trigger: "paid", autoPrint: false, einvoicing: false }),
    ).toBe("skip_auto_off");
    expect(
      invoicePrintDecision({
        trigger: "dian_accepted",
        autoPrint: false,
        einvoicing: true,
      }),
    ).toBe("skip_auto_off");
  });

  it("la reimpresión manual imprime SIEMPRE, con el automático apagado y con la DIAN de por medio", () => {
    expect(
      invoicePrintDecision({ trigger: "reprint", autoPrint: false, einvoicing: true }),
    ).toBe("print");
    expect(
      invoicePrintDecision({ trigger: "reprint", autoPrint: true, einvoicing: false }),
    ).toBe("print");
  });
});

describe("invoicePrinterWhere — a qué impresoras", () => {
  it("sin elección: todas las de tipo factura activas, como siempre", () => {
    expect(invoicePrinterWhere("rest-1", null)).toEqual({
      restaurantId: "rest-1",
      active: true,
      kind: "factura",
    });
  });

  it("con elección: SÓLO esa, activa, sin mirar el tipo (puede ser de comanda)", () => {
    const where = invoicePrinterWhere("rest-1", "p-cocina");
    expect(where).toEqual({ restaurantId: "rest-1", active: true, id: "p-cocina" });
    expect(where).not.toHaveProperty("kind");
  });

  it("siempre acotado al comercio y a las activas", () => {
    for (const chosen of [null, "p-1"]) {
      const where = invoicePrinterWhere("rest-9", chosen);
      expect(where.restaurantId).toBe("rest-9");
      expect(where.active).toBe(true);
    }
  });
});

describe("invoiceDedupeKey", () => {
  it("es la misma clave para el comprobante del cobro y la factura electrónica de la aceptación", () => {
    expect(invoiceDedupeKey("inv-1")).toBe("invoice:inv-1");
  });
});

describe("invoicePrintDecision — factura emitida ANTES de cobrar", () => {
  it("'Imprimir factura' (pre_issue) imprime siempre: lo pidió un humano, con o sin automático", () => {
    for (const einvoicing of [true, false]) {
      expect(invoicePrintDecision({ trigger: "pre_issue", autoPrint: false, einvoicing })).toBe("print");
      expect(invoicePrintDecision({ trigger: "pre_issue", autoPrint: true, einvoicing })).toBe("print");
    }
  });

  it("si la DIAN la acepta más tarde (barrido / consulta), sale aunque el automático esté apagado", () => {
    expect(
      invoicePrintDecision({
        trigger: "dian_accepted",
        autoPrint: false,
        einvoicing: true,
        issuedBeforePayment: true,
      }),
    ).toBe("print");
    // Una factura emitida al cobrar sigue respetando el automático apagado.
    expect(
      invoicePrintDecision({ trigger: "dian_accepted", autoPrint: false, einvoicing: true }),
    ).toBe("skip_auto_off");
  });

  it("el cobro de una cuenta ya facturada no saca papel con facturación electrónica", () => {
    expect(
      invoicePrintDecision({ trigger: "paid", autoPrint: true, einvoicing: true, issuedBeforePayment: true }),
    ).toBe("skip_waits_dian");
  });
});

/**
 * PARIDAD DEL `autoPrint` FORZADO (el tiquete de caja).
 *
 * `enqueueInvoicePrintDetailed` pasó a aceptar un `autoPrint` opcional:
 * lo usa el POS para que el tiquete de mostrador lo decida el
 * interruptor de la CAJA (`posPrintTicket`) y no el general de facturas
 * del comercio. La decisión en sí no cambió —`invoicePrintDecision`
 * sigue recibiendo un booleano—, así que lo que hay que fijar es la
 * COMPOSICIÓN: sin ese argumento manda el del comercio.
 */
describe("el tiquete de caja no cambia la decisión de las demás facturas", () => {
  /** La misma composición que hace la cola, tal cual. */
  const resuelto = (forzado: boolean | undefined, comercio: boolean | null) =>
    forzado ?? comercio ?? true;

  it.each([
    [true, false, "print"],
    [true, true, "skip_waits_dian"],
    [false, false, "skip_auto_off"],
    [false, true, "skip_auto_off"],
  ] as const)(
    "comercio autoPrint=%s einvoicing=%s → %s, igual que en main",
    (comercio, einvoicing, esperado) => {
      expect(resuelto(undefined, comercio)).toBe(comercio);
      expect(
        invoicePrintDecision({
          trigger: "paid",
          autoPrint: resuelto(undefined, comercio),
          einvoicing,
        }),
      ).toBe(esperado);
    },
  );

  it("sin el del comercio decidido sigue imprimiendo, como hoy", () => {
    expect(resuelto(undefined, null)).toBe(true);
  });

  it("y forzarlo manda sobre el del comercio, en los dos sentidos", () => {
    // Caja con tiquete encendido en un comercio con la impresión
    // automática apagada: sale papel.
    expect(resuelto(true, false)).toBe(true);
    expect(
      invoicePrintDecision({ trigger: "paid", autoPrint: resuelto(true, false), einvoicing: false }),
    ).toBe("print");
    // Y al revés: caja sin tiquete en un comercio que sí imprime.
    expect(resuelto(false, true)).toBe(false);
    expect(
      invoicePrintDecision({ trigger: "paid", autoPrint: resuelto(false, true), einvoicing: false }),
    ).toBe("skip_auto_off");
  });
});
