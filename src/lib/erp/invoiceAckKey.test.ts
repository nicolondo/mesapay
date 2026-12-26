import { describe, expect, it } from "vitest";
import { invoiceAckKey } from "./invoiceAckKey";

// Caso de la revisión (R2): dos líneas cambian precio de lista y descuento
// con el MISMO neto, IVA y totales de la factura; lo enviado sí cambia.
const line = (listCents: number, discountCents: number) => ({
  listCents, discountPct: null, discountCents, netCents: listCents - discountCents, taxCents: 0, incCents: 0,
});
const base = {
  rows: [{ key: "total", diffCents: -530_000 }], reasons: ["Hay renglones que no cuadran"],
  extras: { incCents: 0, retefuenteCents: 0, reteIvaCents: 0, reteIcaCents: 0 }, adjustmentCents: 0,
  orderDiscount: { pct: null, cents: null },
};

describe("clave de la casilla «Revisé las diferencias»", () => {
  it("cambia si cambian el precio de lista o el descuento enviados, aunque el neto sea el mismo", () => {
    const before = invoiceAckKey({ ...base, lines: [line(4_100_000, 10_000), line(3_000_000, 20_000)] });
    const after = invoiceAckKey({ ...base, lines: [line(4_110_000, 20_000), line(2_990_000, 10_000)] });
    expect(after).not.toBe(before);
  });

  it("cambia con cualquier retención, el ajuste o el descuento del total", () => {
    const key = invoiceAckKey({ ...base, lines: [line(100, 0)] });
    expect(invoiceAckKey({ ...base, lines: [line(100, 0)], extras: { ...base.extras, retefuenteCents: 1 } })).not.toBe(key);
    expect(invoiceAckKey({ ...base, lines: [line(100, 0)], adjustmentCents: 1 })).not.toBe(key);
    expect(invoiceAckKey({ ...base, lines: [line(100, 0)], orderDiscount: { pct: 5, cents: null } })).not.toBe(key);
  });

  it("es estable con los mismos importes (volver a lo aprobado lo recupera)", () => {
    expect(invoiceAckKey({ ...base, lines: [line(100, 0), null] })).toBe(invoiceAckKey({ ...base, lines: [line(100, 0), null] }));
  });
});
